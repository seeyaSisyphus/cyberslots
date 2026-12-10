import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  SubagentCardKernelController,
  createInitialSubagentCardState,
  reduceSubagentCardKernel,
  type SubagentCardKernelProfile,
  type SubagentCardKernelSignal,
} from './index';

const PROFILE_VARIANTS: SubagentCardKernelProfile[] = [
  { cardMode: 'patch', closeDebounceMs: 500, splitCardsSupported: false, supportsCards: true, boundedClosedMax: 64 },
  { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: true, supportsCards: true, boundedClosedMax: 64 },
  { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false, supportsCards: true, defaultBackground: true },
  { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false, supportsCards: false },
];

const arbSignal: fc.Arbitrary<SubagentCardKernelSignal> = fc.oneof(
  fc.record({
    kind: fc.constant('subagent.signal' as const),
    phase: fc.constant('opened' as const),
    toolCallId: fc.constantFrom('sub-1', 'sub-2', 'split:0'),
    turnId: fc.constantFrom(1, 2),
    title: fc.constantFrom('Explore repo', 'Run suite'),
    model: fc.option(fc.constantFrom('model-a', 'model-b'), { nil: undefined }),
    modelSource: fc.constantFrom('engine' as const, 'configured' as const, 'inherited' as const),
    isBackground: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('subagent.signal' as const),
    phase: fc.constant('meta' as const),
    toolCallId: fc.constantFrom('sub-1', 'sub-2', 'split:0'),
    model: fc.constantFrom('model-c', 'model-d'),
    modelSource: fc.constantFrom('engine' as const, 'configured' as const, 'inherited' as const),
  }),
  fc.record({
    kind: fc.constant('subagent.signal' as const),
    phase: fc.constant('progress' as const),
    toolCallId: fc.constantFrom('sub-1', 'sub-2', 'split:0'),
    line: fc.constantFrom('', 'step 1', 'step 2'),
  }),
  fc.record({
    kind: fc.constant('subagent.signal' as const),
    phase: fc.constant('settled' as const),
    toolCallId: fc.constantFrom('sub-1', 'sub-2', 'split:0'),
    status: fc.constantFrom('completed' as const, 'failed' as const, 'canceled' as const),
    summary: fc.constantFrom('done', 'err'),
    immediate: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('subagent.control' as const),
    op: fc.constant('flush-due' as const),
  }),
  fc.record({
    kind: fc.constant('subagent.control' as const),
    op: fc.constant('cancel-all' as const),
  }),
);

describe('SubagentCardKernel (K7) model property tests', () => {
  it('enforces monotonic terminal transitions, supportsCards suppression, and empty line preservation', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROFILE_VARIANTS),
        fc.array(arbSignal, { minLength: 1, maxLength: 35 }),
        (profile, signals) => {
          let state = createInitialSubagentCardState();
          let clock = 1_000;
          const terminalSeen = new Set<string>();
          const nonEmptyLines = new Map<string, string>();

          for (const sig of signals) {
            clock += 200;
            const res = reduceSubagentCardKernel(state, sig, profile, clock);
            state = res.state;

            // `opened` 对同一 toolCallId 是**重开**（新一次尝试）：卡片行内容按新卡从空开始，
            // 不应把上一张卡的非空行当成「必须保留」。故重开时清掉该 id 的记忆，
            // 让下面的不变量只在同一张卡的生命周期内成立。
            if (
              sig.kind === 'subagent.signal' &&
              (sig.phase === 'opened' || sig.phase === 'settled' || sig.phase === 'cancelled')
            ) {
              // opened 是重开（新一次尝试）；settled/cancelled 按产品语义会清空旧进度行
              // （除非终态帧自带新行）。两者都意味着「上一段非空行」不再要求保留。
              nonEmptyLines.delete(sig.toolCallId);
            }

            if (profile.supportsCards === false) {
              expect(res.frames).toEqual([]);
              continue;
            }

            expect(state.settledOrder.length).toBeLessThanOrEqual(profile.boundedClosedMax ?? 64);

            for (const frame of res.frames) {
              if (frame.kind !== 'tool.upsert') continue;
              expect(frame.mode).toBe(profile.cardMode);
              expect(frame.toolKind).toBe('task');
              expect(terminalSeen.has(frame.toolCallId)).toBe(false);
              if (frame.status === 'completed' || frame.status === 'failed' || frame.status === 'canceled') {
                terminalSeen.add(frame.toolCallId);
              }
            }

            if (sig.kind === 'subagent.signal' && sig.phase === 'progress' && !terminalSeen.has(sig.toolCallId)) {
              const rec = state.cards[sig.toolCallId];
              if (rec) {
                const prev = nonEmptyLines.get(sig.toolCallId);
                if (prev !== undefined) {
                  expect((rec.line ?? '').length).toBeGreaterThan(0);
                }
                if (rec.line && rec.line.length > 0) {
                  nonEmptyLines.set(sig.toolCallId, rec.line);
                }
              }
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('enforces debounced close timing via injected clockMs and modelSource precedence', () => {
    let clock = 10_000;
    const frames: Array<{ toolCallId: string; status?: string }> = [];
    const ctrl = new SubagentCardKernelController(
      { cardMode: 'patch', closeDebounceMs: 500, splitCardsSupported: false },
      (f) => {
        if (f.kind === 'tool.upsert') frames.push({ toolCallId: f.toolCallId, status: f.status });
      },
      { clock: { now: () => clock } },
    );

    ctrl.submit({
      kind: 'subagent.signal',
      phase: 'opened',
      toolCallId: 'sub-db',
      turnId: 1,
      model: 'engine-model',
      modelSource: 'engine',
    });
    ctrl.submit({
      kind: 'subagent.signal',
      phase: 'meta',
      toolCallId: 'sub-db',
      model: 'fallback-inherited',
      modelSource: 'inherited',
    });
    expect(ctrl.getCard('sub-db')?.model).toBe('engine-model');

    ctrl.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: 'sub-db',
      status: 'completed',
      summary: 'ok',
    });
    expect(frames.some((f) => f.status === 'completed')).toBe(false);

    clock += 300;
    ctrl.submit({ kind: 'subagent.control', op: 'flush-due' });
    expect(frames.some((f) => f.status === 'completed')).toBe(false);

    clock += 200;
    ctrl.submit({ kind: 'subagent.control', op: 'flush-due' });
    expect(frames.filter((f) => f.status === 'completed')).toHaveLength(1);
  });

  it('bounds closedMeta and settledOrder at boundedClosedMax and allows split-card runEpoch advance', () => {
    const ctrl = new SubagentCardKernelController({
      cardMode: 'patch',
      closeDebounceMs: 0,
      splitCardsSupported: true,
      boundedClosedMax: 8,
    });
    for (let i = 0; i < 20; i++) {
      const id = `card-${i}`;
      ctrl.submit({ kind: 'subagent.signal', phase: 'opened', toolCallId: id, turnId: 1, model: `m-${i}` });
      ctrl.submit({ kind: 'subagent.signal', phase: 'settled', toolCallId: id, status: 'completed' });
    }
    expect(ctrl.currentState.settledOrder).toHaveLength(8);
    expect(Object.keys(ctrl.currentState.closedMeta)).toHaveLength(8);

    // Split slot with higher runEpoch re-opens cleanly
    ctrl.submit({ kind: 'subagent.signal', phase: 'opened', toolCallId: 'split-1', turnId: 1, runEpoch: 1 });
    ctrl.submit({ kind: 'subagent.signal', phase: 'settled', toolCallId: 'split-1', status: 'completed', runEpoch: 1 });
    const reopened = ctrl.submit({ kind: 'subagent.signal', phase: 'opened', toolCallId: 'split-1', turnId: 2, runEpoch: 2 });
    expect(reopened.duplicateIgnored).toBe(false);
    expect(reopened.frames).toHaveLength(1);
    expect(ctrl.getTurnId('split-1')).toBe(2);
  });

  it('preserves birth turnId across progress, settled, and cancel-all and exposes getTurnId after close', () => {
    const emitted: Array<{ toolCallId: string; turnId: number; status: string }> = [];
    const ctrl = new SubagentCardKernelController(
      { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: false, emitCancelOnInterrupt: true },
      (f) => {
        if (f.kind === 'tool.upsert') {
          emitted.push({ toolCallId: f.toolCallId, turnId: f.turnId, status: f.status ?? '' });
        }
      },
    );

    ctrl.submit({ kind: 'subagent.signal', phase: 'opened', toolCallId: 'bg-1', turnId: 1, title: 'Worker' });
    ctrl.submit({ kind: 'subagent.signal', phase: 'progress', toolCallId: 'bg-1', turnId: 2, line: 'running' });
    ctrl.submit({ kind: 'subagent.signal', phase: 'settled', toolCallId: 'bg-1', turnId: 2, status: 'completed', summary: 'done' });
    expect(ctrl.getTurnId('bg-1')).toBe(1);
    expect(emitted.every((f) => f.turnId === 1)).toBe(true);

    ctrl.submit({ kind: 'subagent.signal', phase: 'opened', toolCallId: 'bg-2', turnId: 3, title: 'Worker 2' });
    ctrl.submit({ kind: 'subagent.control', op: 'cancel-all', turnId: 4, cancelText: 'Interrupted' });
    expect(ctrl.getTurnId('bg-2')).toBe(3);
    expect(emitted.filter((f) => f.toolCallId === 'bg-2').every((f) => f.turnId === 3)).toBe(true);
  });

  it('原卡复醒 wave 递增可解锁已终态卡并推进 progress/settled/cancel-all', () => {
    const emitted: ReturnType<typeof reduceSubagentCardKernel>['frames'][number][] = [];
    const ctrl = new SubagentCardKernelController(
      { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false, supportsCards: true, emitCancelOnInterrupt: true },
      (f) => emitted.push(f),
    );
    ctrl.submit({ kind: 'subagent.signal', phase: 'opened', toolCallId: 'w-1', turnId: 1, title: 'Sub' });
    ctrl.submit({ kind: 'subagent.signal', phase: 'settled', toolCallId: 'w-1', turnId: 1, status: 'completed', summary: 'r1' });
    expect(ctrl.getCard('w-1')?.status).toBe('completed');
    expect(ctrl.getClosedMeta('w-1')?.wave).toBeUndefined();

    // 同 wave 迟到信号继续被终态门禁吞掉
    const lateSameWave = ctrl.submit({ kind: 'subagent.signal', phase: 'progress', toolCallId: 'w-1', turnId: 1, line: 'late' });
    expect(lateSameWave.duplicateIgnored).toBe(true);

    // wave: 2 解锁重开
    const reopen = ctrl.submit({
      kind: 'subagent.signal',
      phase: 'opened',
      toolCallId: 'w-1',
      turnId: 1,
      wave: 2,
      isBackground: true,
    });
    expect(reopen.duplicateIgnored).toBe(false);
    expect(ctrl.getCard('w-1')?.status).toBe('in_progress');
    expect(ctrl.getCard('w-1')?.wave).toBe(2);

    const prog = ctrl.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId: 'w-1',
      turnId: 1,
      wave: 2,
      line: 'Wave 2 working',
    });
    expect(prog.duplicateIgnored).toBe(false);

    ctrl.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: 'w-1',
      turnId: 1,
      wave: 2,
      status: 'completed',
      summary: 'r2',
    });
    expect(ctrl.getCard('w-1')?.status).toBe('completed');
    expect(ctrl.getCard('w-1')?.line).toBeUndefined();
    expect(ctrl.getClosedMeta('w-1')?.wave).toBe(2);
    expect(ctrl.getTurnId('w-1')).toBe(1);

    // 直接通过 settled 推进到 Wave 3（不经 progress）：若未传新 line 必须清掉旧 line；若传入新 line 则更新
    ctrl.submit({
      kind: 'subagent.signal',
      phase: 'progress',
      toolCallId: 'w-1',
      turnId: 1,
      wave: 2,
      line: 'Wave 2 stale line',
    });
    ctrl.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: 'w-1',
      turnId: 1,
      wave: 3,
      status: 'completed',
      summary: 'r3',
    });
    expect(ctrl.getCard('w-1')?.wave).toBe(3);
    expect(ctrl.getCard('w-1')?.line).toBeUndefined();

    ctrl.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: 'w-1',
      turnId: 1,
      wave: 4,
      status: 'completed',
      line: 'Wave 4 final line',
      summary: 'r4',
    });
    expect(ctrl.getCard('w-1')?.wave).toBe(4);
    expect(ctrl.getCard('w-1')?.line).toBe('Wave 4 final line');
  });
});
