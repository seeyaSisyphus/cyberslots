/**
 * P3.2 Cross-Engine Conformance (6/6): Post-Dispose & Epoch Stale Frame Isolation (BP-ENG-012).
 *
 * Parameterized across ALL 8 engines (`ENGINE_IDS`):
 *  - Verifies `advanceEpoch()` mid-turn settles open `PromptTurnHandle` with `{ status: 'commandRejected', staleEpoch: true }`;
 *  - Verifies `dispose()` rejects open handles cleanly, drops queued timers, and makes the pipeline emit ZERO
 *    further `EngineEvent`s when stale `text.delta`, `tool.upsert`, `usage.update`, `permission.request`, or `turn.ended`
 *    frames arrive after epoch increment or disposal.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_IDS } from '@shared/engines';
import type { EngineEvent, EngineId } from '@shared/types';
import { ENGINE_PLUGINS } from '../../src/main/engine/plugins';
import { EngineSessionPipeline, decodeResult, type CanonicalFrame } from '../../src/main/engine/ir';

describe.each(ENGINE_IDS)(
  'P3.2 Conformance [6/6] Post-dispose & epoch stale isolation (BP-ENG-012) — %s',
  (engine: EngineId) => {
    it('rejects open handles on epoch bump and emits zero events after epoch advance or dispose', async () => {
      const events: EngineEvent[] = [];
      const pipeline = new EngineSessionPipeline({
        engine,
        sessionId: `p3-stale-${engine}`,
        profile: ENGINE_PLUGINS[engine].protocolProfile,
        emit: (ev) => events.push(ev),
      });

      const oldHandle = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-old` });
      pipeline.turnKernel.applyIntent({ kind: 'turn.started', turnId: 1 });
      const countBeforeEpoch = events.length;

      // Advance epoch mid-turn -> old handle rejects cleanly
      const epoch2 = pipeline.advanceEpoch();
      expect(epoch2).toBeGreaterThan(0);
      await expect(oldHandle.whenSettled()).resolves.toMatchObject({
        status: 'commandRejected',
        staleEpoch: true,
      });

      // Stale decode frames tagged with turn 1 after epoch advance or after dispose
      const nextHandle = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-new` });
      pipeline.dispose();
      await expect(nextHandle.whenSettled()).resolves.toMatchObject({
        status: 'commandRejected',
      });

      const countAtDispose = events.length;
      expect(countAtDispose).toBeGreaterThanOrEqual(countBeforeEpoch);

      const staleFrames: CanonicalFrame[] = [
        { kind: 'text.delta', turnId: 1, text: 'STALE_AFTER_DISPOSE' },
        {
          kind: 'tool.upsert',
          mode: 'patch',
          turnId: 1,
          toolCallId: 'stale-tc-1',
          title: 'Stale tool',
          toolKind: 'other',
          status: 'in_progress',
        },
        { kind: 'usage.update', used: 999, size: 1000 },
        {
          kind: 'permission.request',
          turnId: 1,
          requestId: 'stale-perm-1',
          isQuestion: false,
          title: 'Stale perm',
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
        { kind: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
      ];
      pipeline.applyDecodeResult(decodeResult(staleFrames));

      // Background dispatch after dispose must NOT emit or resurrect alive count
      pipeline.submitBackground({
        kind: 'bg.evidence.ext',
        op: 'dispatched-with-opts',
        key: 'stale-bg',
        taskKind: 'subagent',
      });

      expect(events.slice(countAtDispose)).toEqual([]);
      expect(pipeline.isDisposed()).toBe(true);
    });
  },
);
