/**
 * P3.2 Cross-Engine Conformance (3/6): Usage Delta, Subagent Rollup & Zero Double-Count.
 *
 * Parameterized across ALL 8 engines (`ENGINE_IDS`):
 *  - Exercises `EngineSessionPipeline.usage` (K3 `UsageKernelController`) with each engine's real `UsageKernelProfile`;
 *  - Verifies step vs cumulative delta accounting (`cumulative` baseline diff avoids double-counting repeated snapshots);
 *  - Verifies subagent rollup respects `profile.usage.foldSubagentIntoParent`;
 *  - Verifies `turn.ended.usage` delivered through `TurnLifecycleKernel` + `foldMessages` never inflates tokens.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_IDS } from '@shared/engines';
import { buildFoldCtx } from '@shared/foldContext';
import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, EngineId, UnifiedMessage } from '@shared/types';
import { ENGINE_PLUGINS } from '../../src/main/engine/plugins';
import { EngineSessionPipeline } from '../../src/main/engine/ir';

describe.each(ENGINE_IDS)(
  'P3.2 Conformance [3/6] Usage delta & subagent rollup (zero double-count) — %s',
  (engine: EngineId) => {
    it('accounts cumulative deltas without double-counting and respects profile subagent rollup', () => {
      const events: EngineEvent[] = [];
      let folded: UnifiedMessage[] = [];

      const pipeline = new EngineSessionPipeline({
        engine,
        sessionId: `p3-usage-${engine}`,
        profile: ENGINE_PLUGINS[engine].protocolProfile,
        emit: (ev) => {
          events.push(ev);
          folded = foldMessages(folded, ev, buildFoldCtx({ event: ev, engine, lang: 'en' }));
        },
      });

      const handle = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-u1` });
      pipeline.usage.submit({ kind: 'usage.control', op: 'turn-started', turnId: 1, atMs: 990 });
      const includesCache = pipeline.profile.usage.rawInputIncludesCache === true;

      // Feed cumulative watermark twice with identical totals, then step forward once
      pipeline.usage.submit({
        kind: 'usage.sample',
        turnId: 1,
        lane: 'main-cumulative',
        timing: { untimed: 'engine-no-signal' },
        raw: { input: includesCache ? 120 : 100, cacheRead: 20, output: 30 },
        calls: 1,
        model: `${engine}-model`,
        atMs: 1_000,
      });
      // Exact duplicate cumulative report must contribute ZERO additional tokens
      pipeline.usage.submit({
        kind: 'usage.sample',
        turnId: 1,
        lane: 'main-cumulative',
        timing: { untimed: 'engine-no-signal' },
        raw: { input: includesCache ? 120 : 100, cacheRead: 20, output: 30 },
        calls: 0,
        model: `${engine}-model`,
        atMs: 1_050,
      });
      // Subagent rollup lane: folded ONLY when profile.usage.foldSubagentIntoParent !== false
      pipeline.usage.submit({
        kind: 'usage.sample',
        turnId: 1,
        lane: 'subagent',
        timing: { untimed: 'engine-no-signal' },
        raw: { input: includesCache ? 45 : 40, cacheRead: 5, output: 10 },
        calls: 1,
        model: `${engine}-model`,
        atMs: 1_100,
      });

      const settled = pipeline.usage.finish({ turnId: 1 });
      const expectSubagent = pipeline.profile.usage.foldSubagentIntoParent !== false;
      const expectedInput = expectSubagent ? 165 : 120;
      const expectedCache = expectSubagent ? 25 : 20;
      const expectedOutput = expectSubagent ? 40 : 30;

      expect(settled).toBeDefined();
      expect(settled?.inputTokens).toBe(expectedInput);
      expect(settled?.cachedInputTokens).toBe(expectedCache);
      expect(settled?.outputTokens).toBe(expectedOutput);

      pipeline.turnKernel.applyIntent({ kind: 'text.delta', turnId: 1, text: 'usage check' });
      handle.settle('end_turn', { usage: settled });

      const turnEndEv = events.find((e) => e.type === 'turn.ended');
      expect(turnEndEv).toMatchObject({
        type: 'turn.ended',
        usage: {
          inputTokens: expectedInput,
          outputTokens: expectedOutput,
          cachedInputTokens: expectedCache,
        },
      });
      const statsMsg = folded.find((m) => m.kind === 'turn_end');
      expect(statsMsg).toBeDefined();

      pipeline.dispose();
    });
  },
);
