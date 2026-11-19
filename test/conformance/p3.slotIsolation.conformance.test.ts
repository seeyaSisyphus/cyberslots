/**
 * P3.2 Cross-Engine Conformance (2/6): Multi-Slot Isolation & Settled-Slot Hijack Lock (BP-ENG-020).
 *
 * Parameterized across ALL 8 engines (`ENGINE_IDS`):
 *  - Concurrent foreground + spontaneous-bg + compact slots inside `EngineSessionPipeline.turnKernel`;
 *  - Settling spontaneous-bg and compact slots leaves foreground open and session status `'running'`;
 *  - Late `text.delta`, late `turn.started` reopen, and `bindEngineTurnId` targeting settled slots are locked out,
 *    producing lifecycle anomalies without polluting active foreground turn text or `foldMessages`.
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
  'P3.2 Conformance [2/6] Multi-slot isolation & BP-ENG-020 lock — %s',
  (engine: EngineId) => {
    it('isolates overlapping slots and blocks late frames from hijacking settled slots', async () => {
      const events: EngineEvent[] = [];
      const anomalies: string[] = [];
      let folded: UnifiedMessage[] = [];

      const pipeline = new EngineSessionPipeline({
        engine,
        sessionId: `p3-slot-${engine}`,
        profile: ENGINE_PLUGINS[engine].protocolProfile,
        emit: (ev) => {
          events.push(ev);
          folded = foldMessages(folded, ev, buildFoldCtx({ event: ev, engine, lang: 'en' }));
        },
        onLifecycleAnomaly: (detail) => anomalies.push(detail),
      });

      const fg = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-fg-1` });
      const bg = pipeline.beginPrompt({ kind: 'spontaneous-bg', engineTurnId: `${engine}-bg-1` });
      const cmp = pipeline.beginPrompt({ kind: 'compact', engineTurnId: `${engine}-cmp-1` });

      expect(pipeline.turnKernel.openSlots().map((s) => s.kind)).toEqual([
        'foreground',
        'spontaneous-bg',
        'compact',
      ]);
      expect(pipeline.turnKernel.slotForEngineTurnId(`${engine}-fg-1`)?.localTurnId).toBe(1);
      expect(pipeline.turnKernel.slotForEngineTurnId(`${engine}-bg-1`)?.localTurnId).toBe(2);
      expect(pipeline.turnKernel.slotForEngineTurnId(`${engine}-cmp-1`)?.localTurnId).toBe(3);

      // Stream text strictly into foreground slot 1 while bg & compact settle independently
      pipeline.turnKernel.applyIntent({ kind: 'text.delta', turnId: 1, text: 'FG_CLEAN_START ' });
      bg.settle('background');
      cmp.settle('end_turn');

      await expect(bg.whenSettled()).resolves.toMatchObject({ status: 'turnSettled', turnId: 2, stopReason: 'background' });
      await expect(cmp.whenSettled()).resolves.toMatchObject({ status: 'turnSettled', turnId: 3 });

      // Foreground must still be open and active
      expect(pipeline.turnKernel.state()).toBe('running');
      expect(pipeline.turnKernel.hasOpenTurn()).toBe(true);
      expect(pipeline.turnKernel.openSlots().map((s) => s.localTurnId)).toEqual([1]);

      // Settled slot 2 & 3 MUST reject late text/reopen/bind attempts (BP-ENG-020)
      pipeline.turnKernel.applyIntent({ kind: 'text.delta', turnId: 2, text: 'HIJACK_BG' });
      pipeline.turnKernel.applyIntent({ kind: 'turn.started', turnId: 2, origin: 'background' });
      expect(pipeline.turnKernel.bindEngineTurnId(2, `${engine}-bg-hijack`)).toBe(false);
      expect(pipeline.turnKernel.bindEngineTurnId(3, `${engine}-cmp-hijack`)).toBe(false);

      expect(anomalies).toContain('late-frame-on-settled-slot:text.delta:2');
      expect(anomalies).toContain('locked-slot-reopen:2');
      expect(anomalies).toContain(`locked-slot-bind:2:${engine}-bg-hijack`);
      expect(events.some((e) => e.type === 'text.delta' && e.turnId === 2)).toBe(false);

      // Complete foreground cleanly
      pipeline.turnKernel.applyIntent({ kind: 'text.delta', turnId: 1, text: 'FG_CLEAN_END' });
      fg.settle('end_turn');
      await expect(fg.whenSettled()).resolves.toMatchObject({ status: 'turnSettled', turnId: 1, stopReason: 'end_turn' });

      expect(pipeline.turnKernel.state()).toBe('idle');
      expect(pipeline.turnKernel.openSlots()).toEqual([]);

      const assistantText = folded
        .filter((m): m is Extract<UnifiedMessage, { kind: 'text' }> => m.kind === 'text')
        .map((m) => m.text)
        .join('');
      expect(assistantText).toContain('FG_CLEAN_START FG_CLEAN_END');
      expect(assistantText).not.toContain('HIJACK_BG');

      pipeline.dispose();
    });
  },
);
