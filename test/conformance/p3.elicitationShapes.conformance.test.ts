/**
 * P3.2 Cross-Engine Conformance (4/6): Elicitation Shapes (`multiSelect`, `__back__`, `skip`, `other`).
 *
 * Parameterized across ALL 8 engines (`ENGINE_IDS`):
 *  - Drives `EngineSessionPipeline.question` (K6 `QuestionKernelController`) with each engine's real `QuestionKernelProfile`;
 *  - Verifies single-select, `multiSelect`, custom `other` note, explicit `skip` (`defaultSkipOptionId`),
 *    `__back__` step-back navigation, settled write-lockout, and `turn-end` cleanup without losing answers.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_IDS } from '@shared/engines';
import { ASK_BACK_OPTION_ID, type EngineEvent, type EngineId } from '@shared/types';
import { ENGINE_PLUGINS } from '../../src/main/engine/plugins';
import { EngineSessionPipeline } from '../../src/main/engine/ir';

describe.each(ENGINE_IDS)(
  'P3.2 Conformance [4/6] Elicitation shapes (multiSelect / __back__ / skip / other) — %s',
  (engine: EngineId) => {
    it('preserves multiSelect, other custom text, explicit skip, and __back__ navigation invariants', () => {
      const events: EngineEvent[] = [];
      const pipeline = new EngineSessionPipeline({
        engine,
        sessionId: `p3-q-${engine}`,
        profile: ENGINE_PLUGINS[engine].protocolProfile,
        emit: (ev) => events.push(ev),
      });

      const handle = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-q1` });
      const skipId = pipeline.profile.question.defaultSkipOptionId ?? 'skip';

      // Step 0: multiSelect + free-text custom (`other`)
      pipeline.question.submit({
        kind: 'question.signal',
        phase: 'requested',
        requestId: 'flow1:0',
        flowId: 'flow1',
        stepIdx: 0,
        turnId: 1,
        header: 'Pick targets',
        multi: true,
        options: [
          { optionId: 'a', name: 'Option A' },
          { optionId: 'b', name: 'Option B' },
        ],
        atMs: 100,
      });
      pipeline.question.submit({
        kind: 'question.signal',
        phase: 'answered',
        requestId: 'flow1:0',
        selected: ['a', 'b'],
        custom: 'extra custom note',
        atMs: 110,
      });
      const rec0 = pipeline.question.getQuestion('flow1:0');
      expect(rec0?.status).toBe('settled');
      expect(rec0?.outcome).toBe('answered');
      expect(rec0?.answer).toEqual({ selected: ['a', 'b'], custom: 'extra custom note' });

      // Settled question MUST ignore late mutation
      const lateWrite = pipeline.question.submit({
        kind: 'question.signal',
        phase: 'skipped',
        requestId: 'flow1:0',
        atMs: 115,
      });
      expect(lateWrite.duplicateIgnored).toBe(true);
      expect(pipeline.question.getQuestion('flow1:0')?.outcome).toBe('answered');

      // Step 1: test __back__ step-back navigation if profile supports back navigation
      pipeline.question.submit({
        kind: 'question.signal',
        phase: 'requested',
        requestId: 'flow1:1',
        flowId: 'flow1',
        stepIdx: 1,
        turnId: 1,
        header: 'Confirm details',
        options: [{ optionId: 'ok', name: 'OK' }],
        atMs: 120,
      });
      expect(ASK_BACK_OPTION_ID).toBe('__back__');
      if (pipeline.profile.question.supportsBackNavigation) {
        const backRes = pipeline.question.submit({
          kind: 'question.signal',
          phase: 'step-back',
          requestId: 'flow1:1',
          emitResolved: false,
          atMs: 130,
        });
        expect(backRes.duplicateIgnored).toBe(false);
        expect(pipeline.question.getQuestion('flow1:1')?.outcome).toBe('cancelled');
      }

      // Explicit skip (`defaultSkipOptionId`) records skipped / empty echo rather than losing explicit skip
      pipeline.question.submit({
        kind: 'question.signal',
        phase: 'requested',
        requestId: 'flow1:2',
        flowId: 'flow1',
        stepIdx: 2,
        turnId: 1,
        header: 'Optional note',
        options: [
          { optionId: 'yes', name: 'Yes' },
          { optionId: skipId, name: 'Skip' },
        ],
        atMs: 140,
      });
      pipeline.question.submit({
        kind: 'question.signal',
        phase: 'skipped',
        requestId: 'flow1:2',
        selected: [skipId],
        atMs: 150,
      });
      expect(pipeline.question.getQuestion('flow1:2')?.status).toBe('settled');

      // Open question settles cleanly on turn-end
      pipeline.question.submit({
        kind: 'question.signal',
        phase: 'requested',
        requestId: 'flow1:3',
        flowId: 'flow1',
        stepIdx: 3,
        turnId: 1,
        header: 'Dangling step',
        options: [{ optionId: 'x', name: 'X' }],
        atMs: 160,
      });
      pipeline.question.submit({
        kind: 'question.control',
        op: 'turn-ended',
        turnId: 1,
        forceSettle: true,
        atMs: 170,
      });
      expect(pipeline.question.pendingCount()).toBe(0);

      handle.settle('end_turn');
      pipeline.dispose();
    });
  },
);
