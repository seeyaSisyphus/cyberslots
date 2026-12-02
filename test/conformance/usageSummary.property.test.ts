/**
 * usageSummary 性质测试（G6，fast-check）。
 *
 * 1. `mergeSessionUsageTotals` 速率界定不等式与未计时排除：
 *    存在未计时下行（`output > 0` 且 `genMs === 0 / rateMs === 0 / rateOutput === 0`）时，
 *    未计时行绝不得拉高 `tokensPerSec`；合并速率必须落在已计时来源速率区间 `[min, max]` 内，
 *    且已计时覆盖率 `< 50%` 时 `tokensPerSec` 为 `undefined`。
 * 2. `splitTurnDurations`（经 `summarizeMessages` / `summarizeTurnMetrics`）实测优先：
 *    当 `apiDurationMs > 0` 且回合内工具卡均带耗时区间时，`toolMs` 恒等于区间并集
 *    `toolUnionMs(intervals, turnEndAt, wallMs)`（严禁用 `wallMs - llmMs` 反推），
 *    且当 `apiDurationMs <= wallMs - toolMs - standaloneWaitMs` 时满足
 *    `llmMs + toolMs + standaloneWaitMs <= wallMs`。
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';

import type { SessionUsageCost, UnifiedMessage, UsageInfo } from '@shared/types';
import {
  mergeSessionUsageTotals,
  splitTurnDurations,
  summarizeMessages,
  summarizeTurnMetrics,
  type SessionUsageSummary,
} from '@shared/usageSummary';

interface Interval {
  start: number;
  end: number;
}

/** 独立参考实现：把区间夹到 [turnEndAt - wallMs, turnEndAt] 后求并集总时长。 */
function referenceToolUnionMs(
  intervals: readonly Interval[],
  turnEndAt: number,
  wallMs: number,
): number {
  if (intervals.length === 0) return 0;
  const lo = wallMs > 0 ? turnEndAt - wallMs : Number.NEGATIVE_INFINITY;
  const hi = wallMs > 0 ? turnEndAt : Number.POSITIVE_INFINITY;
  const clipped: Interval[] = [];
  for (const iv of intervals) {
    const start = Math.max(iv.start, lo);
    const end = Math.min(iv.end, hi);
    if (end > start) clipped.push({ start, end });
  }
  if (clipped.length === 0) return 0;
  clipped.sort((a, b) => a.start - b.start);
  let total = 0;
  let curStart = clipped[0]!.start;
  let curEnd = clipped[0]!.end;
  for (let i = 1; i < clipped.length; i += 1) {
    const next = clipped[i]!;
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  return total + (curEnd - curStart);
}

const arbTimedTurnSpec = fc.record({
  inputTokens: fc.integer({ min: 1, max: 50_000 }),
  outputTokens: fc.integer({ min: 1, max: 50_000 }),
  apiDurationMs: fc.integer({ min: 100, max: 60_000 }),
  extraWallMs: fc.integer({ min: 0, max: 30_000 }),
});

function buildTimedSummary(
  turns: ReadonlyArray<{
    inputTokens: number;
    outputTokens: number;
    apiDurationMs: number;
    extraWallMs: number;
  }>,
): { summary: SessionUsageSummary; turnRates: number[] } {
  const baseAt = 1_700_000_000_000;
  const messages: UnifiedMessage[] = [];
  const turnRates: number[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i]!;
    const turnId = i + 1;
    const startAt = baseAt + i * 200_000;
    const wallMs = t.apiDurationMs + t.extraWallMs;
    messages.push(
      {
        kind: 'user',
        id: `u-${turnId}`,
        turnId,
        text: 'q',
        createdAt: startAt,
      },
      {
        kind: 'text',
        id: `txt-${turnId}`,
        turnId,
        text: 'a',
        streaming: false,
        createdAt: startAt + 10,
      },
      {
        kind: 'turn_end',
        id: `te-${turnId}`,
        turnId,
        stopReason: 'end_turn',
        durationMs: wallMs,
        apiDurationMs: t.apiDurationMs,
        createdAt: startAt + wallMs,
        usage: {
          inputTokens: t.inputTokens,
          outputTokens: t.outputTokens,
          apiCalls: 1,
        },
      },
    );
    turnRates.push(t.outputTokens / (t.apiDurationMs / 1000));
  }
  return { summary: summarizeMessages(messages), turnRates };
}

describe('usageSummary properties (G6)', () => {
  it('Property 1a: untimed ledger output with genMs===0 must not inflate tokensPerSec and obeys 50% timed coverage gate', () => {
    fc.assert(
      fc.property(
        fc.array(arbTimedTurnSpec, { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 1, max: 200_000 }),
        fc.integer({ min: 1, max: 10 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 50_000 }),
        (turns, untimedLedgerOutput, untimedCalls, includeRace, untimedRaceOutput) => {
          const { summary, turnRates } = buildTimedSummary(turns);
          expect(summary.rateMs).toBeGreaterThan(0);
          expect(summary.rateOutput).toBeGreaterThan(0);

          const ledger: SessionUsageCost['ledger'] = {
            calls: untimedCalls,
            input: 100,
            output: untimedLedgerOutput,
            cached: 0,
            genMs: 0,
            toolCalls: 0,
            rateMs: 0,
            rateOutput: 0,
          };
          const race: SessionUsageCost['race'] | null = includeRace
            ? {
                sessions: 1,
                calls: 1,
                input: 50,
                output: untimedRaceOutput,
                cached: 0,
                costUsd: 0,
                costPartial: false,
                genMs: 0,
                rateMs: 0,
                rateOutput: 0,
              }
            : null;

          const merged = mergeSessionUsageTotals(summary, { ledger, race });
          const timedRate = summary.rateOutput / (summary.rateMs / 1000);
          const minRate = Math.min(...turnRates);
          const maxRate = Math.max(...turnRates);
          const totalOutput = summary.output + ledger.output + (race?.output ?? 0);
          const coverage = totalOutput > 0 ? summary.rateOutput / totalOutput : 1;

          if (coverage < 0.5 - 1e-12) {
            expect(merged.tokensPerSec).toBeUndefined();
          } else if (coverage >= 0.5 + 1e-12) {
            expect(merged.tokensPerSec).toBeDefined();
            expect(merged.tokensPerSec!).toBeCloseTo(timedRate, 6);
            expect(merged.tokensPerSec!).toBeGreaterThanOrEqual(minRate - 1e-9);
            expect(merged.tokensPerSec!).toBeLessThanOrEqual(maxRate + 1e-9);
          }

          if (merged.tokensPerSec !== undefined) {
            expect(merged.tokensPerSec).toBeLessThanOrEqual(maxRate + 1e-9);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it('Property 1b: merged tokensPerSec lies in [min, max] of timed sources and extra untimed output never raises rate', () => {
    const arbSourceTimed = fc.option(
      fc.record({
        rateOutput: fc.integer({ min: 1, max: 50_000 }),
        rateMs: fc.integer({ min: 100, max: 60_000 }),
        untimedOutput: fc.integer({ min: 0, max: 40_000 }),
      }),
      { nil: undefined },
    );

    fc.assert(
      fc.property(
        fc.array(arbTimedTurnSpec, { minLength: 1, maxLength: 4 }),
        arbSourceTimed,
        arbSourceTimed,
        fc.integer({ min: 1, max: 100_000 }),
        (turns, ledgerSpec, raceSpec, extraUntimed) => {
          const { summary, turnRates } = buildTimedSummary(turns);
          const rates = [...turnRates];

          const ledger: SessionUsageCost['ledger'] | null = ledgerSpec
            ? {
                calls: 1,
                input: 100,
                output: ledgerSpec.rateOutput + ledgerSpec.untimedOutput,
                cached: 0,
                genMs: ledgerSpec.rateMs,
                toolCalls: 0,
                rateMs: ledgerSpec.rateMs,
                rateOutput: ledgerSpec.rateOutput,
              }
            : null;
          if (ledgerSpec) rates.push(ledgerSpec.rateOutput / (ledgerSpec.rateMs / 1000));

          const race: SessionUsageCost['race'] | null = raceSpec
            ? {
                sessions: 1,
                calls: 1,
                input: 80,
                output: raceSpec.rateOutput + raceSpec.untimedOutput,
                cached: 0,
                costUsd: 0,
                costPartial: false,
                genMs: raceSpec.rateMs,
                rateMs: raceSpec.rateMs,
                rateOutput: raceSpec.rateOutput,
              }
            : null;
          if (raceSpec) rates.push(raceSpec.rateOutput / (raceSpec.rateMs / 1000));

          const minRate = Math.min(...rates);
          const maxRate = Math.max(...rates);
          const merged = mergeSessionUsageTotals(summary, { ledger, race });
          const timedOutput =
            summary.rateOutput + (ledger?.rateOutput ?? 0) + (race?.rateOutput ?? 0);
          const coverage = merged.output > 0 ? timedOutput / merged.output : 1;

          if (coverage < 0.5 - 1e-12) {
            expect(merged.tokensPerSec).toBeUndefined();
          } else if (coverage >= 0.5 + 1e-12) {
            expect(merged.tokensPerSec).toBeDefined();
            expect(merged.tokensPerSec!).toBeGreaterThanOrEqual(minRate - 1e-9);
            expect(merged.tokensPerSec!).toBeLessThanOrEqual(maxRate + 1e-9);
          }

          // Adding pure untimed output to ledger must never inflate tokensPerSec.
          const inflatedLedger: SessionUsageCost['ledger'] = {
            calls: (ledger?.calls ?? 0) + 1,
            input: (ledger?.input ?? 0) + 50,
            output: (ledger?.output ?? 0) + extraUntimed,
            cached: ledger?.cached ?? 0,
            genMs: ledger?.genMs ?? 0,
            toolCalls: ledger?.toolCalls ?? 0,
            rateMs: ledger?.rateMs ?? 0,
            rateOutput: ledger?.rateOutput ?? 0,
          };
          const mergedExtra = mergeSessionUsageTotals(summary, { ledger: inflatedLedger, race });
          if (merged.tokensPerSec === undefined) {
            expect(mergedExtra.tokensPerSec).toBeUndefined();
          }
          if (mergedExtra.tokensPerSec !== undefined) {
            expect(mergedExtra.tokensPerSec).toBeLessThanOrEqual(maxRate + 1e-9);
            if (merged.tokensPerSec !== undefined) {
              expect(mergedExtra.tokensPerSec).toBeCloseTo(merged.tokensPerSec, 6);
            }
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it('Property 2: with apiDurationMs > 0 and known tool_call intervals, toolMs equals toolUnionMs and never uses wallMs - llmMs', () => {
    const arbToolInterval = fc.record({
      offsetMs: fc.integer({ min: -3_000, max: 60_000 }),
      durationMs: fc.integer({ min: 0, max: 30_000 }),
    });

    const arbTurnWithTools = fc
      .record({
        wallMs: fc.integer({ min: 5_000, max: 120_000 }),
        toolSpecs: fc.array(arbToolInterval, { minLength: 1, maxLength: 6 }),
        standaloneWaitMs: fc.integer({ min: 0, max: 10_000 }),
        toolBoundPermMs: fc.integer({ min: 0, max: 5_000 }),
        // Include both residual-bounded and potentially exceeding apiDurationMs values
        apiFractionBps: fc.integer({ min: 500, max: 10_500 }),
        outputTokens: fc.integer({ min: 10, max: 5_000 }),
      })
      .map((spec) => {
        // Ensure non-zero residual gap in most runs so wallMs - llmMs differs from toolUnionMs.
        const turnStartAt = 1_700_000_000_000;
        const turnEndAt = turnStartAt + spec.wallMs;
        const intervals: Interval[] = spec.toolSpecs.map((t) => ({
          start: turnStartAt + t.offsetMs,
          end: turnStartAt + t.offsetMs + t.durationMs,
        }));
        const expectedToolMs = referenceToolUnionMs(intervals, turnEndAt, spec.wallMs);
        const maxWait = Math.max(0, spec.wallMs - expectedToolMs - 100);
        const standaloneWaitMs = Math.min(spec.standaloneWaitMs, maxWait);
        const apiDurationMs = Math.max(1, Math.round((spec.wallMs * spec.apiFractionBps) / 10_000));
        return {
          ...spec,
          standaloneWaitMs,
          apiDurationMs,
        };
      });

    fc.assert(
      fc.property(fc.array(arbTurnWithTools, { minLength: 1, maxLength: 4 }), (turnSpecs) => {
        const baseAt = 1_700_000_000_000;
        const messages: UnifiedMessage[] = [];
        let sumExpectedToolMs = 0;
        let sumExpectedLlmMs = 0;
        let sumWallMs = 0;
        let sumStandaloneWaitMs = 0;
        let allBoundedByResidual = true;

        const perTurnExpected: Array<{
          endId: string;
          expectedToolMs: number;
          expectedLlmMs: number;
          wallMs: number;
          standaloneWaitMs: number;
          bounded: boolean;
        }> = [];

        for (let i = 0; i < turnSpecs.length; i += 1) {
          const spec = turnSpecs[i]!;
          const turnId = i + 1;
          const turnStartAt = baseAt + i * 300_000;
          const turnEndAt = turnStartAt + spec.wallMs;
          const intervals: Interval[] = [];

          messages.push({
            kind: 'user',
            id: `u-${turnId}`,
            turnId,
            text: 'q',
            createdAt: turnStartAt,
          });

          for (let j = 0; j < spec.toolSpecs.length; j += 1) {
            const ts = spec.toolSpecs[j]!;
            const start = turnStartAt + ts.offsetMs;
            intervals.push({ start, end: start + ts.durationMs });
            const toolCallId = `tc-${turnId}-${j}`;
            messages.push({
              kind: 'tool_call',
              id: toolCallId,
              turnId,
              toolCallId,
              title: 'tool',
              toolKind: 'execute',
              status: 'completed',
              durationMs: ts.durationMs,
              createdAt: start,
            });
            if (j === 0 && spec.toolBoundPermMs > 0) {
              // Tool-bound permission must NOT be added to standaloneWaitMs.
              messages.push({
                kind: 'permission',
                id: `perm-bound-${turnId}`,
                turnId,
                requestId: `req-bound-${turnId}`,
                toolCallId,
                title: 'approve tool',
                options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
                answeredOptionId: 'yes',
                createdAt: start,
                resolvedAt: start + spec.toolBoundPermMs,
              });
            }
          }

          if (spec.standaloneWaitMs > 0) {
            messages.push({
              kind: 'ask_user',
              id: `ask-${turnId}`,
              turnId,
              requestId: `req-ask-${turnId}`,
              question: 'clarify?',
              options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
              answeredOptionId: 'a',
              createdAt: turnStartAt,
              resolvedAt: turnStartAt + spec.standaloneWaitMs,
            });
          }

          const endId = `te-${turnId}`;
          const usage: UsageInfo = {
            inputTokens: 100,
            outputTokens: spec.outputTokens,
            apiCalls: 1 + spec.toolSpecs.length,
          };
          messages.push({
            kind: 'turn_end',
            id: endId,
            turnId,
            stopReason: 'end_turn',
            durationMs: spec.wallMs,
            apiDurationMs: spec.apiDurationMs,
            createdAt: turnEndAt,
            usage,
          });

          const expectedToolMs = referenceToolUnionMs(intervals, turnEndAt, spec.wallMs);
          const expectedLlmMs = Math.min(spec.apiDurationMs, spec.wallMs);
          const bounded =
            spec.apiDurationMs <= spec.wallMs - expectedToolMs - spec.standaloneWaitMs;
          if (!bounded) allBoundedByResidual = false;

          sumExpectedToolMs += expectedToolMs;
          sumExpectedLlmMs += expectedLlmMs;
          sumWallMs += spec.wallMs;
          sumStandaloneWaitMs += spec.standaloneWaitMs;
          perTurnExpected.push({
            endId,
            expectedToolMs,
            expectedLlmMs,
            wallMs: spec.wallMs,
            standaloneWaitMs: spec.standaloneWaitMs,
            bounded,
          });
        }

        const summary = summarizeMessages(messages);
        const byTurn = summarizeTurnMetrics(messages);

        expect(summary.toolMs).toBe(sumExpectedToolMs);
        expect(summary.llmMs).toBe(sumExpectedLlmMs);
        expect(summary.wallMs).toBe(sumWallMs);
        if (allBoundedByResidual) {
          expect(summary.llmMs + summary.toolMs + sumStandaloneWaitMs).toBeLessThanOrEqual(
            summary.wallMs,
          );
        }

        for (const item of perTurnExpected) {
          const tip = byTurn.get(item.endId);
          expect(tip).toBeDefined();
          expect(tip!.toolMs).toBe(item.expectedToolMs);
          expect(tip!.llmMs).toBe(item.expectedLlmMs);
          if (item.bounded) {
            expect(tip!.llmMs! + tip!.toolMs! + item.standaloneWaitMs).toBeLessThanOrEqual(
              item.wallMs,
            );
          }
        }
      }),
      { numRuns: 80 },
    );
  });

  it('Property 3: splitTurnDurations 恒等守恒 (llm + tool + wait + other === wall) 与 0.5 精确边界 / live untimedOutput / wallMs / NaN 防护', () => {
    // A. splitTurnDurations 墙钟守恒 property（覆盖 bounded apiDurationMs 与 wallMs - tool - wait fallback）
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 120_000 }),
        fc.array(
          fc.record({
            offsetMs: fc.integer({ min: -2_000, max: 60_000 }),
            durationMs: fc.integer({ min: 0, max: 25_000 }),
          }),
          { minLength: 0, maxLength: 6 },
        ),
        fc.integer({ min: 0, max: 10_000 }),
        fc.boolean(),
        fc.integer({ min: 1, max: 10_000 }),
        (wallMs, rawTools, rawWaitMs, hasApi, apiBps) => {
          const turnStartAt = 1_700_000_000_000;
          const turnEndAt = turnStartAt + wallMs;
          const intervals: Interval[] = rawTools.map((t) => ({
            start: turnStartAt + t.offsetMs,
            end: turnStartAt + t.offsetMs + t.durationMs,
          }));
          const toolMs = referenceToolUnionMs(intervals, turnEndAt, wallMs);
          const remainingForWait = Math.max(0, wallMs - toolMs);
          const standaloneWaitMs = Math.min(rawWaitMs, remainingForWait);
          const residual = Math.max(0, wallMs - toolMs - standaloneWaitMs);
          const apiDurationMs = hasApi ? Math.round((residual * apiBps) / 10_000) : 0;

          const split = splitTurnDurations({
            wallMs,
            turnEndAt,
            apiDurationMs,
            toolIntervals: intervals,
            toolCalls: intervals.length,
            toolDurationKnown: intervals.length,
            standaloneWaitMs,
          });
          expect(split.unreliable).toBe(false);
          expect(split.toolMs).toBe(toolMs);
          expect(split.llmMs + split.toolMs + standaloneWaitMs + split.otherMs).toBe(wallMs);
          if (!hasApi) expect(split.otherMs).toBe(0);
        },
      ),
      { numRuns: 100 },
    );

    // B. Fuzz live untimedOutputTokens & ledger.wallMs + exact 0.5 coverage boundary
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 1_000, max: 60_000 }),
        fc.integer({ min: 1_000, max: 60_000 }),
        fc.integer({ min: 0, max: 30_000 }),
        (timedOut, untimedOut, apiMs, wallMs, ledgerWallMs) => {
          const msgs: UnifiedMessage[] = [
            { kind: 'user', id: 'u-1', turnId: 1, text: 'hi', createdAt: 10_000 },
            {
              kind: 'turn_end',
              id: 'te-1',
              turnId: 1,
              stopReason: 'end_turn',
              durationMs: wallMs,
              apiDurationMs: apiMs,
              createdAt: 10_000 + wallMs,
              usage: {
                inputTokens: 100,
                outputTokens: timedOut + untimedOut,
                apiCalls: 1,
                ...(untimedOut > 0 ? { untimedOutputTokens: untimedOut } : {}),
              },
            },
          ];
          const summary = summarizeMessages(msgs);
          expect(summary.rateOutput).toBe(timedOut);
          expect(summary.rateMs).toBe(Math.min(apiMs, wallMs));

          const totals = mergeSessionUsageTotals(summary, {
            ledger: {
              calls: 1,
              input: 10,
              output: 0,
              cached: 0,
              genMs: 0,
              toolCalls: 0,
              wallMs: ledgerWallMs,
            },
          });
          expect(totals.wallMs).toBe(wallMs + ledgerWallMs);
          const expectedMinOut = timedOut + untimedOut;
          if (timedOut / expectedMinOut >= 0.5) {
            expect(totals.tokensPerSec).toBeCloseTo(timedOut / (Math.min(apiMs, wallMs) / 1000), 6);
          } else {
            expect(totals.tokensPerSec).toBeUndefined();
          }
        },
      ),
      { numRuns: 80 },
    );

    // Exact 0.5 boundary + NaN/Infinity guard
    const baseSummary = summarizeMessages([
      {
        kind: 'turn_end',
        id: 'te-half',
        turnId: 1,
        stopReason: 'end_turn',
        durationMs: 2_000,
        apiDurationMs: 2_000,
        createdAt: 2_000,
        usage: { inputTokens: 10, outputTokens: 200, untimedOutputTokens: 100, apiCalls: 1 },
      },
    ]);
    expect(mergeSessionUsageTotals(baseSummary).tokensPerSec).toBeCloseTo(50, 6);

    const belowHalf = summarizeMessages([
      {
        kind: 'turn_end',
        id: 'te-below',
        turnId: 1,
        stopReason: 'end_turn',
        durationMs: 2_000,
        apiDurationMs: 2_000,
        createdAt: 2_000,
        usage: { inputTokens: 10, outputTokens: 200, untimedOutputTokens: 101, apiCalls: 1 },
      },
    ]);
    expect(mergeSessionUsageTotals(belowHalf).tokensPerSec).toBeUndefined();

    const poisoned = mergeSessionUsageTotals(baseSummary, {
      ledger: {
        calls: Number.NaN,
        input: 0,
        output: 0,
        cached: 0,
        genMs: Number.POSITIVE_INFINITY,
        toolCalls: 0,
        wallMs: Number.NaN,
        rateMs: Number.NaN,
        rateOutput: Number.POSITIVE_INFINITY,
      },
    });
    expect(poisoned.genMs).toBe(2_000);
    expect(poisoned.wallMs).toBe(2_000);
    expect(poisoned.tokensPerSec).toBeCloseTo(50, 6);
  });
});
