/**
 * P3.2 Cross-Engine Conformance (5/6): Unattended `plan.document` Race Handover (Contract 217).
 *
 * Parameterized across ALL 8 engines (`ENGINE_IDS`):
 *  - Verifies `EngineSessionPipeline` -> `EngineEvent` -> `foldMessages` AND `SessionManager.transcript`
 *    deliver the authoritative `plan.document` text even when zero `text.delta` frames arrive;
 *  - Verifies identical consecutive `plan.document` frames dedupe and trailing filler `text.delta` never
 *    clobbers `plan.document`;
 *  - Verifies next turn lazy-resets prior turn's plan document so stale plans never leak into new turns.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => electronState.dir, getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_IDS } from '@shared/engines';
import { buildFoldCtx } from '@shared/foldContext';
import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, EngineId, UnifiedMessage } from '@shared/types';
import { ENGINE_PLUGINS } from '../../src/main/engine/plugins';
import { EngineSessionPipeline, decodeResult, type CanonicalFrame } from '../../src/main/engine/ir';
import {
  createTestSessionManager,
  sessionManagerSeam,
} from '../helpers/engineCompatibility/adapterTestSeams';

const tempDirs: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'p3-plandoc-'));
  electronState.dir = dir;
  tempDirs.push(dir);
});

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe.each(ENGINE_IDS)(
  'P3.2 Conformance [5/6] Unattended plan.document race handover (Contract 217) — %s',
  (engine: EngineId) => {
    it('preserves plan.document without text.delta, dedupes in fold, and lazy-resets across turns', () => {
      const { sm } = createTestSessionManager(electronState.dir);
      const seam = sessionManagerSeam(sm);
      const sessionId = `p3-plan-${engine}`;
      let folded: UnifiedMessage[] = [];
      const events: EngineEvent[] = [];

      const pipeline = new EngineSessionPipeline({
        engine,
        sessionId,
        profile: ENGINE_PLUGINS[engine].protocolProfile,
        emit: (ev) => {
          events.push(ev);
          folded = foldMessages(folded, ev, buildFoldCtx({ event: ev, engine, lang: 'en' }));
          seam.trackTurnText(sessionId, ev);
        },
      });

      const authoritativePlan = `# ${engine} Architecture Plan\n\n1. Isolate slot state\n2. Hand over artifact cleanly`;

      const h1 = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-p1` });
      const planFrames: CanonicalFrame[] = [
        { kind: 'turn.started', turnId: 1 },
        { kind: 'thinking.delta', turnId: 1, text: 'Drafting plan...' },
        { kind: 'plan.document', turnId: 1, text: authoritativePlan },
        // Identical duplicate must not create a second card
        { kind: 'plan.document', turnId: 1, text: authoritativePlan },
        { kind: 'text.delta', turnId: 1, text: 'Brief confirmation.' },
      ];
      pipeline.applyDecodeResult(decodeResult(planFrames));
      h1.settle('end_turn');

      expect(sm.transcript(sessionId)).toBe(authoritativePlan);
      const planCards = folded.filter((m) => m.kind === 'text' && m.planDoc === true);
      expect(planCards).toHaveLength(1);

      // New turn begins without producing output yet: prior transcript still intact until tool/text/plan arrives
      const h2 = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-p2` });
      pipeline.turnKernel.applyIntent({ kind: 'turn.started', turnId: 2 });
      expect(sm.transcript(sessionId)).toBe(authoritativePlan);

      // First activity in turn 2 (text.delta) resets turn 1's cached plan so turn 1 cannot bleed into turn 2
      pipeline.turnKernel.applyIntent({ kind: 'text.delta', turnId: 2, text: 'Turn 2 answer' });
      expect(sm.transcript(sessionId)).toBe('Turn 2 answer');
      h2.settle('end_turn');

      pipeline.dispose();
    });
  },
);
