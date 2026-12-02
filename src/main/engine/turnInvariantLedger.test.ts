/**
 * G1 交互生命周期四规则的单测（直接打 ledger 公开 API，不经 monitor / compatAudit）。
 *
 * 覆盖：
 *   · `permission.tombstone-replay-conflict`（runtime，compatAudit 通道路由入口）；
 *   · `permission.blocking-mismatch`（runtime，session.status 与开放卡两向错配）；
 *   · `permission.premature-cancel-on-turn-end`（runtime，正常收尾后裸取消存活卡）；
 *   · `permission.foreground-unsettled-at-turn-end`（ci-only，正常收尾仍开着前台卡）。
 *
 * 每条规则都配正例、反例、幂等断言；状态有界与 fail-open 单独成组。刻意不用
 * `as any` / `as unknown as` 读私有字段：所有断言只依赖公开方法/统计。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  readInteractionResolution,
  withInteractionResolution,
  type InteractionResolutionSource,
} from '@shared/interactionResolution';
import type { EngineEvent, SessionStatus } from '@shared/types';

import { canonicalFrameToEngineEvent, EngineSessionPipeline, QuestionKernelController, TurnLifecycleKernel } from './ir';
import { DEFAULT_KIMI_FALLBACK_PROFILE } from './plugins/kimi.plugin';
import { KapInteractionLifecycle } from './kimi/kapInteractionResponder';
import { QuestionFlowController, questionResolvedEventFromState } from './lifecycle/questionFlowController';
import {
  ALL_INVARIANT_CODES,
  CI_ONLY_CODES,
  createInvariantLedger,
  INVARIANT_CODE_DISPOSITION,
  INVARIANT_MAX_OPEN_INTERACTIONS,
  INVARIANT_MAX_STEER_ENTRIES,
  INVARIANT_RETIRED_TTL_MS,
  RUNTIME_CODES,
  type SteerInvariantProfile,
} from './turnInvariantLedger';

const SESSION = 'g1-ledger-session';
const ENGINE = 'kimi' as const;

function started(turnId: number): EngineEvent {
  return { type: 'turn.started', turnId };
}

function ended(
  turnId: number,
  stopReason = 'end_turn',
  userStopped?: boolean,
): EngineEvent {
  return {
    type: 'turn.ended',
    turnId,
    stopReason,
    ...(userStopped === true ? { userStopped: true } : {}),
  };
}

function status(value: SessionStatus, detail?: string): EngineEvent {
  return detail === undefined
    ? { type: 'session.status', status: value }
    : { type: 'session.status', status: value, detail };
}

function permissionRequest(
  requestId: string,
  options: {
    turnId?: number;
    isQuestion?: boolean;
    background?: boolean;
    blocking?: boolean;
    persistence?: 'turn' | 'session';
  } = {},
): EngineEvent {
  return {
    type: 'permission.request',
    turnId: options.turnId ?? 1,
    requestId,
    isQuestion: options.isQuestion ?? true,
    title: 'question',
    ...(options.background === true ? { background: true } : {}),
    ...(options.blocking === undefined ? {} : { blocking: options.blocking }),
    ...(options.persistence === undefined ? {} : { persistence: options.persistence }),
    options: [
      { optionId: 'a', name: 'A', kind: 'allow_once' },
      { optionId: 'b', name: 'B', kind: 'allow_once' },
    ],
  };
}

function resolved(requestId: string, optionId?: string, note?: string): EngineEvent {
  return {
    type: 'permission.resolved',
    requestId,
    ...(optionId === undefined ? {} : { optionId }),
    ...(note === undefined ? {} : { note }),
  };
}

function resolvedWithSource(
  requestId: string,
  source: InteractionResolutionSource,
): EngineEvent {
  return withInteractionResolution(resolved(requestId), source);
}

function codes(ledger: ReturnType<typeof createInvariantLedger>, sessionId = SESSION): string[] {
  return ledger.violations(sessionId).map((violation) => violation.code);
}

/** fail-open 专用：模拟 wire 解码后的畸形帧（编译期联合类型表达不了缺字段）。 */
function malformedEvent(payload: Record<string, unknown>): EngineEvent {
  return JSON.parse(JSON.stringify(payload));
}

describe('G1 规则登记', () => {
  it('四个新码的处置正确且与旧码一起构成完整分区', () => {
    expect(INVARIANT_CODE_DISPOSITION['permission.tombstone-replay-conflict']).toBe('runtime');
    expect(INVARIANT_CODE_DISPOSITION['permission.blocking-mismatch']).toBe('runtime');
    expect(INVARIANT_CODE_DISPOSITION['permission.premature-cancel-on-turn-end']).toBe('runtime');
    expect(INVARIANT_CODE_DISPOSITION['permission.foreground-unsettled-at-turn-end']).toBe('ci-only');

    expect(RUNTIME_CODES.has('permission.tombstone-replay-conflict')).toBe(true);
    expect(RUNTIME_CODES.has('permission.blocking-mismatch')).toBe(true);
    expect(RUNTIME_CODES.has('permission.premature-cancel-on-turn-end')).toBe(true);
    expect(CI_ONLY_CODES.has('permission.foreground-unsettled-at-turn-end')).toBe(true);
    expect(RUNTIME_CODES.has('permission.foreground-unsettled-at-turn-end')).toBe(false);

    const union = new Set([...RUNTIME_CODES, ...CI_ONLY_CODES]);
    expect(union).toEqual(new Set(ALL_INVARIANT_CODES));
    expect([...RUNTIME_CODES].filter((code) => CI_ONLY_CODES.has(code))).toEqual([]);
  });
});

describe('permission.blocking-mismatch', () => {
  it('反例：awaiting 只有非阻塞卡 → 报错配；重复 awaiting 幂等', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    ledger.observe(SESSION, status('awaiting'));
    ledger.observe(SESSION, status('awaiting'));

    expect(codes(ledger)).toEqual(['permission.blocking-mismatch']);
    const violation = ledger.violations(SESSION)[0];
    expect(violation?.detail).toMatchObject({
      reason: 'awaiting-with-non-blocking',
      status: 'awaiting',
      blockingOpen: 0,
      nonBlockingOpen: 1,
      requestId: 'bg-1',
    });
  });

  it('正例：awaiting 有阻塞卡（含混合态）不误报；running 也不查', () => {
    const blocking = createInvariantLedger();
    blocking.observe(SESSION, permissionRequest('fg-1'));
    blocking.observe(SESSION, status('awaiting'));
    expect(codes(blocking)).toEqual([]);

    const mixed = createInvariantLedger();
    mixed.observe(SESSION, permissionRequest('fg-1'));
    mixed.observe(SESSION, permissionRequest('bg-1', { blocking: false }));
    mixed.observe(SESSION, status('awaiting'));
    expect(codes(mixed)).toEqual([]);

    const running = createInvariantLedger();
    running.observe(SESSION, permissionRequest('bg-1', { background: true }));
    running.observe(SESSION, status('running'));
    expect(codes(running)).toEqual([]);
  });

  it('反例：idle 仍开着阻塞卡 → 报错配；非阻塞卡/无卡不报', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, permissionRequest('fg-1'));
    ledger.observe(SESSION, status('awaiting'));
    expect(codes(ledger)).toEqual([]);
    ledger.observe(SESSION, status('idle'));
    ledger.observe(SESSION, status('idle'));

    expect(codes(ledger)).toEqual(['permission.blocking-mismatch']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      reason: 'idle-with-blocking',
      status: 'idle',
      blockingOpen: 1,
      nonBlockingOpen: 0,
    });

    const backgroundOnly = createInvariantLedger();
    backgroundOnly.observe(SESSION, permissionRequest('bg-1', { background: true }));
    backgroundOnly.observe(SESSION, status('idle'));
    expect(codes(backgroundOnly)).toEqual([]);

    const empty = createInvariantLedger();
    empty.observe(SESSION, status('awaiting'));
    empty.observe(SESSION, status('idle'));
    expect(codes(empty)).toEqual([]);
  });

  it('结清卡后条件消失，再进入错配是新 episode（只按当前原因 latch）', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    ledger.observe(SESSION, status('awaiting'));
    expect(codes(ledger)).toEqual(['permission.blocking-mismatch']);

    ledger.observe(SESSION, resolved('bg-1', 'a'));
    ledger.observe(SESSION, status('running'));
    ledger.observe(SESSION, permissionRequest('bg-2', { background: true }));
    ledger.observe(SESSION, status('awaiting'));
    expect(codes(ledger)).toEqual([
      'permission.blocking-mismatch',
      'permission.blocking-mismatch',
    ]);
  });

  it('阻塞卡在 idle 期间被结清：后续重复 idle 不再追加', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, permissionRequest('fg-1'));
    ledger.observe(SESSION, status('idle'));
    expect(codes(ledger)).toEqual(['permission.blocking-mismatch']);

    ledger.observe(SESSION, resolved('fg-1', 'a'));
    ledger.observe(SESSION, status('idle'));
    expect(codes(ledger)).toEqual(['permission.blocking-mismatch']);
  });

  it('真实顺序：结清前台卡后的合法 resolved → idle 不误报，滞留 awaiting 则由后续帧或 finalize 拦截', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, permissionRequest('fg-1'));
    ledger.observe(SESSION, status('awaiting'));
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    expect(codes(ledger)).toEqual([]);

    ledger.observe(SESSION, resolved('fg-1', 'a'));
    expect(codes(ledger)).toEqual([]);
    ledger.observe(SESSION, status('idle'));
    expect(codes(ledger)).toEqual([]);

    const stuck = createInvariantLedger();
    stuck.observe(SESSION, permissionRequest('fg-1'));
    stuck.observe(SESSION, status('awaiting'));
    stuck.observe(SESSION, permissionRequest('bg-1', { background: true }));
    stuck.observe(SESSION, resolved('fg-1', 'a'));
    expect(codes(stuck)).toEqual([]);
    expect(stuck.finalize(SESSION).violations.map((violation) => violation.code)).toEqual([
      'permission.blocking-mismatch',
    ]);
    expect(stuck.finalize(SESSION).violations[0]?.detail).toMatchObject({
      reason: 'awaiting-with-non-blocking',
      status: 'awaiting',
      blockingOpen: 0,
      nonBlockingOpen: 1,
      requestId: 'bg-1',
    });

    const nextStatus = createInvariantLedger();
    nextStatus.observe(SESSION, permissionRequest('fg-1'));
    nextStatus.observe(SESSION, status('awaiting'));
    nextStatus.observe(SESSION, permissionRequest('bg-1', { background: true }));
    nextStatus.observe(SESSION, resolved('fg-1', 'a'));
    nextStatus.observe(SESSION, status('awaiting'));
    expect(codes(nextStatus)).toEqual(['permission.blocking-mismatch']);
  });

  it('真实顺序：turn.ended 后重评（存活会话卡 + awaiting 混合态）', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, status('awaiting'));
    // permission.request 即时重评：awaiting 只有非阻塞卡，先报一次。
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    expect(codes(ledger)).toEqual(['permission.blocking-mismatch']);

    ledger.observe(SESSION, ended(1));
    // 同原因仍生效 → latch 不重复报；turn.ended 没有制造第二条。
    expect(codes(ledger)).toEqual(['permission.blocking-mismatch']);
  });
});

describe('permission.premature-cancel-on-turn-end', () => {
  it('反例：正常 end_turn 后裸 resolved 取消会话级卡 → 提前取消', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, resolved('bg-1'));

    expect(codes(ledger)).toEqual(['permission.premature-cancel-on-turn-end']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      requestId: 'bg-1',
      turnId: 1,
      isQuestion: true,
      persistence: 'session',
      stopReason: 'end_turn',
    });
  });

  it('正例：带 optionId 或 note 的延迟作答合法', () => {
    const answered = createInvariantLedger();
    answered.observe(SESSION, started(1));
    answered.observe(SESSION, permissionRequest('bg-1', { background: true }));
    answered.observe(SESSION, ended(1));
    answered.observe(SESSION, resolved('bg-1', 'a'));
    expect(codes(answered)).toEqual([]);

    const noted = createInvariantLedger();
    noted.observe(SESSION, started(1));
    noted.observe(SESSION, permissionRequest('bg-1', { background: true }));
    noted.observe(SESSION, ended(1));
    noted.observe(SESSION, resolved('bg-1', undefined, '自由文本'));
    expect(codes(noted)).toEqual([]);
  });

  it('正例：显式中止后裸取消不误报（存活位被共享策略清掉）', () => {
    for (const ctx of [
      { stopReason: 'cancelled' },
      { stopReason: 'interrupted' },
      { stopReason: 'end_turn', userStopped: true },
    ]) {
      const ledger = createInvariantLedger();
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
      ledger.observe(
        SESSION,
        ended(1, ctx.stopReason, 'userStopped' in ctx ? ctx.userStopped : undefined),
      );
      ledger.observe(SESSION, resolved('bg-1'));
      expect(codes(ledger), `${JSON.stringify(ctx)} 不得报提前取消`).toEqual([]);
    }
  });

  it('正例：先前正常收尾存活、随后显式中止，裸取消仍合法', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(2, 'cancelled'));
    ledger.observe(SESSION, resolved('bg-1'));

    expect(codes(ledger)).toEqual([]);
  });

  it('正例：回合级前台卡在正常收尾后裸取消是诚实收口，不报提前取消', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest('fg-1'));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, resolved('fg-1'));

    expect(codes(ledger)).toEqual(['permission.foreground-unsettled-at-turn-end']);
    expect(codes(ledger)).not.toContain('permission.premature-cancel-on-turn-end');
  });

  it('正例：回合结束前裸取消不报；重复 resolved 幂等', () => {
    const beforeEnd = createInvariantLedger();
    beforeEnd.observe(SESSION, started(1));
    beforeEnd.observe(SESSION, permissionRequest('bg-1', { background: true }));
    beforeEnd.observe(SESSION, resolved('bg-1'));
    beforeEnd.observe(SESSION, ended(1));
    expect(codes(beforeEnd)).toEqual([]);

    const duplicate = createInvariantLedger();
    duplicate.observe(SESSION, started(1));
    duplicate.observe(SESSION, permissionRequest('bg-1', { background: true }));
    duplicate.observe(SESSION, ended(1));
    duplicate.observe(SESSION, resolved('bg-1'));
    duplicate.observe(SESSION, resolved('bg-1'));
    expect(codes(duplicate)).toEqual(['permission.premature-cancel-on-turn-end']);
  });

  it('显式 persistence=session 的阻塞卡同样按共享策略存活（维度正交）', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest('sess-1', { persistence: 'session' }));
    // 阻塞卡开在 idle 上会另报 blocking-mismatch；这里先切 awaiting 再收尾。
    ledger.observe(SESSION, status('awaiting'));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, resolved('sess-1'));

    const violations = ledger.violations(SESSION);
    expect(violations.map((violation) => violation.code)).toEqual([
      'permission.premature-cancel-on-turn-end',
    ]);
    expect(violations[0]?.detail).toMatchObject({ persistence: 'session' });
  });

  it('合法收口来源全豁免：cancelAll/dispose/dismiss/权威终态/对账缺席/返回上一题', () => {
    const sources: InteractionResolutionSource[] = [
      'local-cancel',
      'authoritative-ended',
      'reconcile-absent',
      'navigation',
    ];
    for (const source of sources) {
      const ledger = createInvariantLedger();
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
      ledger.observe(SESSION, ended(1));
      ledger.observe(SESSION, resolvedWithSource('bg-1', source));
      expect(codes(ledger), `${source} 裸收口不得报提前取消`).toEqual([]);
    }

    const bareAnswered = createInvariantLedger();
    bareAnswered.observe(SESSION, started(1));
    bareAnswered.observe(SESSION, permissionRequest('bg-1', { background: true }));
    bareAnswered.observe(SESSION, ended(1));
    bareAnswered.observe(SESSION, resolvedWithSource('bg-1', 'answered'));
    expect(codes(bareAnswered)).toEqual(['permission.premature-cancel-on-turn-end']);
  });

  it('真实顺序：cancelAll 在 turn.ended 之后收卡，来源 local-cancel 不误伤', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, resolvedWithSource('bg-1', 'local-cancel'));
    ledger.observe(SESSION, status('idle'));
    expect(codes(ledger)).toEqual([]);
  });

  it('真实顺序：dispose / dismiss 的裸取消先于任何重放，来源保留', () => {
    for (const source of ['local-cancel', 'reconcile-absent'] as const) {
      const ledger = createInvariantLedger();
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
      ledger.observe(SESSION, ended(1));
      ledger.observe(SESSION, resolvedWithSource('bg-1', source));
      // 迟到重放不再产生第二个 violation。
      ledger.observe(SESSION, resolvedWithSource('bg-1', source));
      expect(codes(ledger), `${source} 顺序收口不得误伤`).toEqual([]);
    }
  });

  it('无来源的裸 resolved 仍然报错（豁免只认显式来源）', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest('bg-1', { background: true }));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, resolved('bg-1'));
    expect(codes(ledger)).toEqual(['permission.premature-cancel-on-turn-end']);
  });
});

describe('permission.foreground-unsettled-at-turn-end（ci-only）', () => {
  it('反例：正常回合收尾仍开着本回合前台卡 → 留 ci-only 证据', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, status('awaiting'));
    ledger.observe(SESSION, permissionRequest('fg-1'));
    ledger.observe(SESSION, ended(1));

    expect(codes(ledger)).toEqual(['permission.foreground-unsettled-at-turn-end']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      requestId: 'fg-1',
      turnId: 1,
      isQuestion: true,
    });
  });

  it('正例：结清、非阻塞、显式中止、并发较新回合都不误报', () => {
    const settled = createInvariantLedger();
    settled.observe(SESSION, started(1));
    settled.observe(SESSION, permissionRequest('fg-1'));
    settled.observe(SESSION, resolved('fg-1', 'a'));
    settled.observe(SESSION, ended(1));
    expect(codes(settled)).toEqual([]);

    const background = createInvariantLedger();
    background.observe(SESSION, started(1));
    background.observe(SESSION, permissionRequest('bg-1', { background: true }));
    background.observe(SESSION, ended(1));
    expect(codes(background)).toEqual([]);

    const aborted = createInvariantLedger();
    aborted.observe(SESSION, started(1));
    aborted.observe(SESSION, permissionRequest('fg-1'));
    aborted.observe(SESSION, ended(1, 'cancelled'));
    expect(codes(aborted)).toEqual([]);

    const newerTurn = createInvariantLedger();
    newerTurn.observe(SESSION, started(1));
    newerTurn.observe(SESSION, started(2));
    newerTurn.observe(SESSION, permissionRequest('fg-2', { turnId: 2 }));
    newerTurn.observe(SESSION, ended(1));
    expect(codes(newerTurn)).toEqual([]);
  });

  it('正例：显式 session 持久化的阻塞卡不算「普通前台」', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, status('awaiting'));
    ledger.observe(SESSION, permissionRequest('sess-1', { persistence: 'session' }));
    ledger.observe(SESSION, ended(1));

    expect(codes(ledger)).toEqual([]);
  });

  it('重复 turn.ended 幂等：duplicate 路径不重复取证', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest('fg-1'));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, ended(1));

    expect(codes(ledger)).toEqual([
      'permission.foreground-unsettled-at-turn-end',
      'turn.ended.duplicate',
    ]);
    expect(
      codes(ledger).filter((code) => code === 'permission.foreground-unsettled-at-turn-end'),
    ).toHaveLength(1);
  });
});

describe('permission.tombstone-replay-conflict', () => {
  it('反例：审计通道路由入口记 runtime 违例，不带 payload/正文', () => {
    const ledger = createInvariantLedger();
    ledger.observeInteractionTombstoneReplayConflict(SESSION, ENGINE, {
      requestId: 'int-1',
      interactionKind: 'approval',
      source: 'reconcile-absent',
      count: 1,
    });

    const violations = ledger.violations(SESSION);
    expect(violations.map((violation) => violation.code)).toEqual([
      'permission.tombstone-replay-conflict',
    ]);
    expect(violations[0]?.eventIndex).toBeNull();
    expect(violations[0]?.eventType).toBeNull();
    expect(violations[0]?.detail).toEqual({
      requestId: 'int-1',
      interactionKind: 'approval',
      source: 'reconcile-absent',
      count: 1,
    });
  });

  it('正例：dedupeByCode 下同会话同码只产出一条，后续只累计计数', () => {
    const ledger = createInvariantLedger({ dedupeByCode: true, retainViolations: false });
    const seen: string[] = [];
    const withSink = createInvariantLedger({
      dedupeByCode: true,
      retainViolations: false,
      onViolation: (violation) => seen.push(violation.code),
    });
    withSink.observeInteractionTombstoneReplayConflict(SESSION, ENGINE, { requestId: 'int-1' });
    withSink.observeInteractionTombstoneReplayConflict(SESSION, ENGINE, { requestId: 'int-2' });
    withSink.observeInteractionTombstoneReplayConflict('other-session', ENGINE, {
      requestId: 'int-3',
    });

    expect(seen).toEqual([
      'permission.tombstone-replay-conflict',
      'permission.tombstone-replay-conflict',
    ]);
    expect(withSink.stats(SESSION).reportedOccurrences).toBe(2);
    expect(withSink.stats('other-session').reportedOccurrences).toBe(1);
    // 上面只用于对照去重语义；这里确认独立实例不串状态。
    expect(ledger.violations(SESSION)).toEqual([]);
  });

  it('正例：forget 后的 TTL 内静默丢弃，过期后可重新建账', () => {
    let now = 10_000;
    const ledger = createInvariantLedger({ now: () => now });
    ledger.observe(SESSION, started(1));
    ledger.forget(SESSION);

    ledger.observeInteractionTombstoneReplayConflict(SESSION, ENGINE, { requestId: 'late' });
    expect(ledger.violations(SESSION)).toEqual([]);

    now += INVARIANT_RETIRED_TTL_MS + 1;
    ledger.observeInteractionTombstoneReplayConflict(SESSION, ENGINE, { requestId: 'fresh' });
    expect(codes(ledger)).toEqual(['permission.tombstone-replay-conflict']);
  });

  it('正例：seal 后不再改账（与 EngineEvent 通道同口径）', () => {
    const ledger = createInvariantLedger();
    ledger.seal(SESSION, 'disposed');
    ledger.observeInteractionTombstoneReplayConflict(SESSION, ENGINE, { requestId: 'x' });
    expect(ledger.violations(SESSION)).toEqual([]);
  });
});

describe('G1 状态有界与 fail-open', () => {
  it('开放交互表按 INVARIANT_MAX_OPEN_INTERACTIONS 精确封顶', () => {
    const ledger = createInvariantLedger();
    for (let i = 0; i < INVARIANT_MAX_OPEN_INTERACTIONS + 72; i += 1) {
      ledger.observe(SESSION, permissionRequest(`req-${i}`));
    }
    expect(ledger.stats(SESSION).openInteractions).toBe(INVARIANT_MAX_OPEN_INTERACTIONS);

    // 最老的已被挤出：结清它不报、也不复活；最新的仍可正常结清。
    ledger.observe(SESSION, resolved('req-0', 'a'));
    expect(codes(ledger)).toEqual([]);
    ledger.observe(SESSION, resolved(`req-${INVARIANT_MAX_OPEN_INTERACTIONS + 71}`, 'a'));
    expect(ledger.stats(SESSION).openInteractions).toBe(
      INVARIANT_MAX_OPEN_INTERACTIONS - 1,
    );
  });

  it('畸形帧 fail-open：observe 不抛错，只累计 monitorErrors', () => {
    const ledger = createInvariantLedger();
    const malformedPermission = malformedEvent({
      type: 'permission.request',
      turnId: 1,
      requestId: 'bad',
      isQuestion: true,
      title: 'bad',
    });
    const malformedResolved = malformedEvent({ type: 'permission.resolved' });
    const malformedStatus = malformedEvent({ type: 'session.status' });

    expect(() => ledger.observe(SESSION, malformedPermission)).not.toThrow();
    expect(() => ledger.observe(SESSION, malformedResolved)).not.toThrow();
    expect(() => ledger.observe(SESSION, malformedStatus)).not.toThrow();
    expect(ledger.stats().monitorErrors).toBe(1);
  });

  it('onViolation 消费者抛错不反抛给会话链路（内部计数）', () => {
    const ledger = createInvariantLedger({
      onViolation: () => {
        throw new Error('consumer failed');
      },
    });
    expect(() => {
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, started(1));
    }).not.toThrow();
    expect(ledger.stats().monitorErrors).toBe(1);
    // 违例本身照常留证：消费者故障不等于观测丢失。
    expect(codes(ledger)).toEqual(['turn.started.duplicate']);
  });

  it('status 先于任何交互/之后 unknown 状态都安全', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, status('starting'));
    ledger.observe(SESSION, status('error'));
    ledger.observe(SESSION, status('running'));
    expect(codes(ledger)).toEqual([]);
    expect(ledger.stats(SESSION).openInteractions).toBe(0);
  });
});

describe('G1 permission.request 单调重放', () => {
  it('显式陈旧重放不降级会话级非阻塞卡，不误报 blocking/turn-end 规则', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, status('idle'));
    ledger.observe(SESSION, permissionRequest('bg-1', {
      background: true,
      blocking: false,
      persistence: 'session',
    }));
    ledger.observe(SESSION, permissionRequest('bg-1', {
      background: false,
      blocking: true,
      persistence: 'turn',
    }));
    ledger.observe(SESSION, ended(1));
    expect(codes(ledger)).toEqual([]);
    expect(ledger.finalize(SESSION).violations).toEqual([]);
  });
});

describe('G1 真实生产者顺序（cancelAll / dispose / dismiss / back）', () => {
  function seededLedger(requestId: string): ReturnType<typeof createInvariantLedger> {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, permissionRequest(requestId, { background: true }));
    ledger.observe(SESSION, ended(1));
    return ledger;
  }

  function kapLifecycle(
    pendingApprovals: Set<string>,
    events: EngineEvent[],
  ): KapInteractionLifecycle {
    const kernel = new TurnLifecycleKernel({
      sessionId: SESSION,
      engine: ENGINE,
      emit: (event) => events.push(event),
    });
    return new KapInteractionLifecycle({
      pendingApprovals,
      planOptionLabels: new Map(),
      questionFlows: new Map(),
      questionSteps: new Map(),
      emitFrame: (frame) => kernel.applyIntent(frame),
      markResolved: () => undefined,
      audit: () => undefined,
      resumeWatchdog: () => undefined,
      busy: () => false,
      agentIds: () => ['main'],
      sessionId: () => SESSION,
      api: async () => ({}),
    });
  }

  it('真实 cancelAll：turn.ended 之后收卡，事件来源 local-cancel，台账不报提前取消', () => {
    const events: EngineEvent[] = [];
    const lifecycle = kapLifecycle(new Set(['bg-1']), events);
    const ledger = seededLedger('bg-1');
    lifecycle.cancelAll();
    for (const event of events) ledger.observe(SESSION, event);
    expect(codes(ledger)).toEqual([]);
  });

  it('真实 dismiss（POST dismissed 2xx）：事件来源 local-cancel，台账不报提前取消', () => {
    const events: EngineEvent[] = [];
    const lifecycle = kapLifecycle(new Set(['bg-1']), events);
    const ledger = seededLedger('bg-1');
    lifecycle.resolve('bg-1', undefined, 'local-cancel');
    for (const event of events) ledger.observe(SESSION, event);
    expect(codes(ledger)).toEqual([]);
  });

  it('真实 dispose：QuestionFlowController 收口事件来源 local-cancel，台账不报提前取消', () => {
    const events: EngineEvent[] = [];
    const flowCtrl = new QuestionFlowController<{ id: string }>({
      questionKernel: new QuestionKernelController(),
      emit: (event) => events.push(event),
    });
    flowCtrl.openQuestion('bg-1', {
      multi: false,
      background: true,
      options: [{ optionId: 'a', name: 'A' }],
      turnId: 1,
    });
    const ledger = seededLedger('bg-1');
    flowCtrl.settleOpen('dispose', { emitResolved: true });
    for (const event of events) ledger.observe(SESSION, event);
    expect(codes(ledger)).toEqual([]);
  });

  it('真实 K6 变异：已升级卡被旧重放降级后，turn-end 裸取消不得借权威来源豁免', () => {
    const events: EngineEvent[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: ENGINE,
      sessionId: SESSION,
      profile: DEFAULT_KIMI_FALLBACK_PROFILE,
      emit: (event) => events.push(event),
    });
    pipeline.question.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'bg-1',
      turnId: 1,
      background: true,
      persistence: 'turn',
    });
    const ledger = seededLedger('bg-1');
    const result = pipeline.settleQuestionsOnTurnEnd({
      stopReason: 'end_turn',
      turnId: 1,
      forceSettle: true,
      emitResolved: true,
    });
    expect(result.settled.map((record) => record.requestId)).toEqual(['bg-1']);
    const resolvedEvents = events.filter(
      (event): event is Extract<EngineEvent, { type: 'permission.resolved' }> =>
        event.type === 'permission.resolved' && event.requestId === 'bg-1',
    );
    expect(resolvedEvents).toHaveLength(1);
    expect(readInteractionResolution(resolvedEvents[0])).toBeUndefined();
    for (const event of resolvedEvents) ledger.observe(SESSION, event);
    expect(codes(ledger)).toEqual(['permission.premature-cancel-on-turn-end']);
  });

  it('真实 cancelAll 函数回调：settleOpen 自定义 emitResolved 仍带 local-cancel，不报提前取消', () => {
    const events: EngineEvent[] = [];
    const flowCtrl = new QuestionFlowController<{ id: string }>({
      questionKernel: new QuestionKernelController(),
      emit: (event) => events.push(event),
    });
    flowCtrl.openQuestion('bg-1', {
      background: true,
      persistence: 'session',
      turnId: 1,
      options: [{ optionId: 'a', name: 'A' }],
    });
    const ledger = seededLedger('bg-1');
    flowCtrl.settleOpen('cancel', {
      emitResolved: (state) => events.push(canonicalFrameToEngineEvent(questionResolvedEventFromState(state))),
    });
    for (const event of events) ledger.observe(SESSION, event);
    expect(codes(ledger)).toEqual([]);
  });

  it('真实 back（返回上一题）：事件来源 navigation，台账不报提前取消', () => {
    const events: EngineEvent[] = [];
    const flowCtrl = new QuestionFlowController<{ id: string }>({
      questionKernel: new QuestionKernelController(),
      emit: (event) => events.push(event),
    });
    const flow = { id: 'flow-1' };
    flowCtrl.beginFlow('flow-1', flow);
    flowCtrl.openStep('f1#0', 'flow-1', flow, 0, { options: [{ optionId: 'a', name: 'A' }] });
    flowCtrl.openStep('f1#1', 'flow-1', flow, 1, { options: [{ optionId: 'a', name: 'A' }] });
    const ledger = seededLedger('f1#1');
    expect(flowCtrl.handleBack('f1#1')).toBeDefined();
    for (const event of events) ledger.observe(SESSION, event);
    expect(codes(ledger)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// G1 steer 生命周期五规则 + 全量历史快照零误报预检
// ---------------------------------------------------------------------------

const CONFIRMABLE_IN_TURN: SteerInvariantProfile = {
  ackMode: 'confirmable',
  turnTopology: 'in-turn',
};
const CONFIRMABLE_HYBRID: SteerInvariantProfile = {
  ackMode: 'confirmable',
  turnTopology: 'hybrid',
};
const BOUNDARY_EMULATED: SteerInvariantProfile = {
  ackMode: 'boundary-emulated',
  turnTopology: 'in-turn',
};
const UNSUPPORTED_STEER: SteerInvariantProfile = {
  ackMode: 'unsupported',
  turnTopology: 'in-turn',
};

function confirmed(turnId: number, messageId: string): EngineEvent {
  return { type: 'steer.confirmed', turnId, messageId };
}

function cancelled(messageId: string, reason: 'user' | 'engine' = 'engine'): EngineEvent {
  return { type: 'steer.cancelled', messageId, reason };
}

function echo(turnId: number, messageId: string, text = 'steer'): EngineEvent {
  return { type: 'user.echo', turnId, text, messageId };
}

function steerLedger(profile: SteerInvariantProfile = CONFIRMABLE_IN_TURN) {
  return createInvariantLedger({ steerProfile: profile });
}

describe('G1 steer 规则登记', () => {
  it('五条新码处置正确：四条 runtime + 一条 ci-only，且全量分区闭合', () => {
    expect(INVARIANT_CODE_DISPOSITION['steer.echo-duplicate']).toBe('runtime');
    expect(INVARIANT_CODE_DISPOSITION['steer.confirmed-unknown-or-stale-epoch']).toBe('runtime');
    expect(INVARIANT_CODE_DISPOSITION['steer.echo-after-own-turn-end']).toBe('runtime');
    expect(INVARIANT_CODE_DISPOSITION['turn.ended-order-inversion']).toBe('runtime');
    expect(INVARIANT_CODE_DISPOSITION['steer.unsettled-at-turn-end']).toBe('ci-only');
    expect(RUNTIME_CODES.has('steer.echo-duplicate')).toBe(true);
    expect(RUNTIME_CODES.has('steer.unsettled-at-turn-end')).toBe(false);
    expect(CI_ONLY_CODES.has('steer.unsettled-at-turn-end')).toBe(true);
    const union = new Set([...RUNTIME_CODES, ...CI_ONLY_CODES]);
    expect(union).toEqual(new Set(ALL_INVARIANT_CODES));
    expect([...RUNTIME_CODES].filter((code) => CI_ONLY_CODES.has(code))).toEqual([]);
  });
});

describe('steer.echo-duplicate', () => {
  it('反例：已登记 steer 的同一 messageId 回显两次', () => {
    const ledger = steerLedger();
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1, epoch: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, echo(1, 'steer-1'));
    ledger.observe(SESSION, echo(1, 'steer-1'));

    expect(codes(ledger)).toEqual(['steer.echo-duplicate']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      messageId: 'steer-1',
      echoCount: 2,
    });
  });

  it('正例：普通 prompt 的同 id 双通道回显（announceUser + prompt 落库）不误报', () => {
    const ledger = steerLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, echo(1, 'prompt-1'));
    ledger.observe(SESSION, echo(1, 'prompt-1'));
    expect(codes(ledger)).toEqual([]);
  });

  it('正例：同一 messageId 重新登记为新一次 steer 后回显计数重置', () => {
    const ledger = steerLedger();
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, echo(1, 'steer-1'));
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 2 });
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, echo(2, 'steer-1'));
    expect(codes(ledger)).toEqual([]);
  });
});

describe('steer.confirmed-unknown-or-stale-epoch', () => {
  it('反例：未登记的确认（含宿主漏接线）', () => {
    const ledger = steerLedger();
    // 宿主已接线（登记过代次）后，未知 id 才可判定；未接线时台账 fail-open。
    ledger.noteSteerEpoch(SESSION, 1);
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, confirmed(1, 'ghost'));
    expect(codes(ledger)).toEqual(['steer.confirmed-unknown-or-stale-epoch']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      messageId: 'ghost',
      reason: 'unregistered',
    });
  });

  it('正例：宿主未接入受理登记时未知确认 fail-open（回放/旧接线不误报）', () => {
    const ledger = steerLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, confirmed(1, 'ghost'));
    expect(codes(ledger)).toEqual([]);
  });

  it('反例：跨代确认（登记代次 < 当前代次）', () => {
    const ledger = steerLedger();
    ledger.noteSteerEpoch(SESSION, 1);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.noteSteerEpoch(SESSION, 2);
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    expect(codes(ledger)).toEqual(['steer.confirmed-unknown-or-stale-epoch']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({ reason: 'stale-epoch' });
  });

  it('正例：同代引擎取消后的合法迟到确认（契约 504）且可回显', () => {
    const ledger = steerLedger();
    ledger.noteSteerEpoch(SESSION, 3);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, cancelled('steer-1', 'engine'));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    ledger.observe(SESSION, echo(1, 'steer-1'));
    expect(codes(ledger)).toEqual([]);
  });

  it('反例：用户撤回后的确认（withdrawn）', () => {
    const ledger = steerLedger();
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, cancelled('steer-1', 'user'));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    expect(codes(ledger)).toEqual(['steer.confirmed-unknown-or-stale-epoch']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({ reason: 'withdrawn' });
  });

  it('反例：重复确认只记一次 duplicate', () => {
    const ledger = steerLedger();
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    expect(codes(ledger)).toEqual(['steer.confirmed-unknown-or-stale-epoch']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({ reason: 'duplicate' });
  });

  it('反例：确认携带已收尾回合号且无引擎取消墓碑（不能凭空复活旧回合）', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    expect(codes(ledger)).toEqual(['steer.confirmed-unknown-or-stale-epoch']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({ reason: 'turn-ended' });
  });

  it('fail-open：畸形确认帧（historical codex 只有 type）不抛错也不误报', () => {
    const ledger = steerLedger();
    expect(() => ledger.observe(SESSION, malformedEvent({ type: 'steer.confirmed' }))).not.toThrow();
    expect(() =>
      ledger.observe(SESSION, malformedEvent({ type: 'steer.confirmed', turnId: 'x' })),
    ).not.toThrow();
    expect(codes(ledger)).toEqual([]);
    expect(ledger.stats().monitorErrors).toBe(0);
  });
});

describe('steer.echo-after-own-turn-end', () => {
  it('反例：回显落进已收尾的自有回合', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, echo(1, 'steer-1'));
    expect(codes(ledger)).toEqual(['steer.echo-after-own-turn-end']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      messageId: 'steer-1',
      turnId: 1,
    });
  });

  it('正例：契约 504 的边界兜底回显 turnId:0 合法', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, echo(0, 'steer-1'));
    expect(codes(ledger)).toEqual([]);
  });

  it('正例：回显落在新开的回合里合法', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, echo(2, 'steer-1'));
    expect(codes(ledger)).toEqual([]);
  });

  it('正例：引擎取消后的迟到真实确认回显（契约 504 豁免）', () => {
    const ledger = steerLedger();
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, cancelled('steer-1', 'engine'));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, confirmed(1, 'steer-1'));
    ledger.observe(SESSION, echo(1, 'steer-1'));
    expect(codes(ledger)).toEqual([]);
  });
});

describe('turn.ended-order-inversion', () => {
  it('正例：真并发（2 收尾时 1 仍打开）不误报', () => {
    const ledger = steerLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(2));
    ledger.observe(SESSION, ended(1));
    expect(codes(ledger)).toEqual([]);
  });

  it('反例：低回合在更高回合收尾后才开始（非并发）', () => {
    const ledger = steerLedger();
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(2));
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    expect(codes(ledger)).toEqual(['turn.ended-order-inversion']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      turnId: 1,
      endedHighWater: 2,
    });
  });

  it('正例：更低回合以 background 收尾（真并发后台）不误报', () => {
    const ledger = steerLedger();
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(2));
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1, 'background'));
    expect(codes(ledger)).toEqual([]);
  });

  it('正例：更高回合本身是 background 收尾不误报', () => {
    const ledger = steerLedger();
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(2, 'background'));
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    expect(codes(ledger)).toEqual([]);
  });
});

describe('steer.unsettled-at-turn-end（ci-only，按 ProtocolProfile.steer）', () => {
  it('反例：confirmable + in-turn 未消费项在 turn.ended 前未取消', () => {
    const ledger = steerLedger();
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    expect(codes(ledger)).toEqual(['steer.unsettled-at-turn-end']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      reason: 'in-turn-unsettled',
      ackMode: 'confirmable',
      topology: 'in-turn',
    });
  });

  it('正例：取消 / 确认 / 回显任一到达即结算', () => {
    for (const settle of [
      cancelled('steer-1', 'engine'),
      confirmed(1, 'steer-1'),
      echo(1, 'steer-1'),
    ]) {
      const ledger = steerLedger();
      ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, settle);
      ledger.observe(SESSION, ended(1));
      expect(codes(ledger)).toEqual([]);
    }
  });

  it('hybrid 交接闭环：回合末允许挂起，下一回合确认即闭环', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    expect(codes(ledger)).toEqual([]);
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, confirmed(2, 'steer-1'));
    ledger.observe(SESSION, ended(2));
    expect(codes(ledger)).toEqual([]);
  });

  it('反例：hybrid 交接跨过一个完整回合仍未结算', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(2));
    expect(codes(ledger)).toEqual(['steer.unsettled-at-turn-end']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({
      reason: 'handoff-unsettled',
      turnId: 2,
      acceptedTurnId: 1,
    });
  });

  it('反例：中止回合必须取消未消费项（hybrid 也不例外）', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1, 'cancelled'));
    expect(codes(ledger)).toEqual(['steer.unsettled-at-turn-end']);
    expect(ledger.violations(SESSION)[0]?.detail).toMatchObject({ reason: 'aborted' });
  });

  it('boundary-emulated：回合末挂起合法，finalize 仍未结算才报（ci-only）', () => {
    const ledger = steerLedger(BOUNDARY_EMULATED);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    expect(codes(ledger)).toEqual([]);
    const report = ledger.finalize(SESSION);
    expect(report.unsettledSteers).toEqual([{ messageId: 'steer-1', turnId: 1 }]);
    expect(report.violations.map((violation) => violation.code)).toEqual([
      'steer.unsettled-at-turn-end',
    ]);
    expect(report.violations[0]?.detail).toMatchObject({ reason: 'finalize' });
  });

  it('unsupported profile：不登记 steer 规则（能力面没有 steer）', () => {
    const ledger = steerLedger(UNSUPPORTED_STEER);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    expect(ledger.finalize(SESSION).violations).toEqual([]);
  });

  it('未注入 ProtocolProfile.steer：ci-only 拓扑规则 fail-open（回放/旧接线不误报）', () => {
    const ledger = createInvariantLedger();
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1), 'kimi');
    ledger.observe(SESSION, ended(1), 'kimi');
    expect(codes(ledger)).toEqual([]);
    expect(ledger.finalize(SESSION).violations.filter((v) => v.code === 'steer.unsettled-at-turn-end')).toEqual([]);
  });

  it('同一未结算项只报一次（不会每帧刷屏）', () => {
    const ledger = steerLedger(CONFIRMABLE_HYBRID);
    ledger.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1));
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(2));
    ledger.observe(SESSION, started(3));
    ledger.observe(SESSION, ended(3));
    expect(codes(ledger).filter((code) => code === 'steer.unsettled-at-turn-end')).toHaveLength(1);
  });
});

describe('steer 台账有界', () => {
  it(`登记 ${INVARIANT_MAX_STEER_ENTRIES + 36} 条后仍有界`, () => {
    const ledger = steerLedger();
    for (let index = 0; index < INVARIANT_MAX_STEER_ENTRIES + 36; index += 1) {
      ledger.noteSteerAccepted(SESSION, `steer-${index}`, { turnId: 1 });
    }
    expect(ledger.stats(SESSION).steerEntries).toBeLessThanOrEqual(INVARIANT_MAX_STEER_ENTRIES);
  });
});

// ---------------------------------------------------------------------------
// G1 终局状态闭环：session.status.running-at-finalize（ci-only）与 hasOpenTurns
// ---------------------------------------------------------------------------

describe('session.status.running-at-finalize（ci-only）', () => {
  it('规则登记为 ci-only 且不进入 runtime 分区', () => {
    expect(INVARIANT_CODE_DISPOSITION['session.status.running-at-finalize']).toBe('ci-only');
    expect(CI_ONLY_CODES.has('session.status.running-at-finalize')).toBe(true);
    expect(RUNTIME_CODES.has('session.status.running-at-finalize')).toBe(false);
  });

  it('反例：end_turn / background 闭合全部回合后仍卡 running（未发 idle）→ finalize 拦截', () => {
    for (const stopReason of ['end_turn', 'background'] as const) {
      const ledger = createInvariantLedger();
      ledger.observe(SESSION, status('idle'));
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, status('running'));
      ledger.observe(SESSION, ended(1, stopReason));

      const report = ledger.finalize(SESSION);
      expect(report.ok, stopReason).toBe(false);
      expect(report.violations.map((v) => v.code)).toEqual(['session.status.running-at-finalize']);
      expect(report.violations[0]?.detail).toEqual({
        status: 'running',
        pendingIdleAfterNormalTurn: true,
      });
    }
  });

  it('反例（防 Pi dispose 掩盖）：正常 end_turn 漏发 idle 后紧跟 closed("disposed") → 仍拦截', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, status('running'));
    ledger.observe(SESSION, ended(1, 'end_turn'));
    ledger.observe(SESSION, status('closed', 'disposed'));

    const report = ledger.finalize(SESSION);
    expect(report.ok).toBe(false);
    expect(report.violations.map((v) => v.code)).toEqual(['session.status.running-at-finalize']);
    expect(report.violations[0]?.detail).toEqual({
      status: 'closed',
      pendingIdleAfterNormalTurn: true,
    });
  });

  it('正例（Pi 截断录制）：dispose 补发 cancelled + closed("disposed") → 不误报', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, status('running'));
    ledger.observe(SESSION, ended(1, 'cancelled'));
    ledger.observe(SESSION, status('closed', 'disposed'));

    const report = ledger.finalize(SESSION);
    expect(report.ok).toBe(true);
    expect(report.violations).toEqual([]);
  });

  it('在途 dispose 与非 dispose 取消边界：mid-turn seal("disposed") 豁免，非 dispose 取消漏 idle 与正常收尾后 seal("disposed") 仍拦截', () => {
    // 1. 静默 dispose 适配器（kimi/omp/dsh/antigravity）在途 dispose：只发 cancelled，不发 idle/closed，由驱动 seal(SESSION, 'disposed') → 不误报
    const midTurnDispose = createInvariantLedger();
    midTurnDispose.observe(SESSION, started(1));
    midTurnDispose.observe(SESSION, status('running'));
    midTurnDispose.observe(SESSION, ended(1, 'cancelled'));
    midTurnDispose.seal(SESSION, 'disposed');
    expect(midTurnDispose.finalize(SESSION).violations).toEqual([]);

    // 2. 非 dispose 取消（无 seal('disposed')）漏发 idle → 仍必须拦截
    const nonDisposedCancel = createInvariantLedger();
    nonDisposedCancel.observe(SESSION, started(1));
    nonDisposedCancel.observe(SESSION, status('running'));
    nonDisposedCancel.observe(SESSION, ended(1, 'cancelled'));
    const nonDisposedReport = nonDisposedCancel.finalize(SESSION);
    expect(nonDisposedReport.ok).toBe(false);
    expect(nonDisposedReport.violations.map((v) => v.code)).toEqual([
      'session.status.running-at-finalize',
    ]);
    expect(nonDisposedReport.violations[0]?.detail).toEqual({
      status: 'running',
      pendingIdleAfterNormalTurn: false,
    });

    // 3. 正常 end_turn / background 漏发 idle 后再 seal(SESSION, 'disposed') → pendingIdleAfterNormalTurn 仍拦截
    for (const stopReason of ['end_turn', 'background'] as const) {
      const normalLeaked = createInvariantLedger();
      normalLeaked.observe(SESSION, started(1));
      normalLeaked.observe(SESSION, status('running'));
      normalLeaked.observe(SESSION, ended(1, stopReason));
      normalLeaked.seal(SESSION, 'disposed');
      const leakedReport = normalLeaked.finalize(SESSION);
      expect(leakedReport.ok, stopReason).toBe(false);
      expect(leakedReport.violations.map((v) => v.code)).toEqual([
        'session.status.running-at-finalize',
      ]);
      expect(leakedReport.violations[0]?.detail).toEqual({
        status: 'running',
        pendingIdleAfterNormalTurn: true,
      });
    }
  });

  it('正例：非 disposed 的 closed / error / 跨回合 awaiting 均清标志且不误报', () => {
    for (const terminal of [
      status('idle'),
      status('error'),
      status('closed'),
      status('closed', 'process-exit'),
    ]) {
      const ledger = createInvariantLedger();
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, status('running'));
      ledger.observe(SESSION, ended(1, 'end_turn'));
      ledger.observe(SESSION, terminal);

      const report = ledger.finalize(SESSION);
      expect(report.ok).toBe(true);
      expect(report.violations).toEqual([]);
    }

    // 跨回合阻塞交互：回合收尾后合法留在 awaiting（不由本规则拦截）
    const awaitingAfterEnd = createInvariantLedger();
    awaitingAfterEnd.observe(SESSION, started(1));
    awaitingAfterEnd.observe(SESSION, status('running'));
    awaitingAfterEnd.observe(
      SESSION,
      permissionRequest('sess-q', { background: false, persistence: 'session' }),
    );
    awaitingAfterEnd.observe(SESSION, ended(1, 'end_turn'));
    awaitingAfterEnd.observe(SESSION, status('awaiting'));
    expect(awaitingAfterEnd.finalize(SESSION).violations).toEqual([]);

    const awaitingBeforeEnd = createInvariantLedger();
    awaitingBeforeEnd.observe(SESSION, started(1));
    awaitingBeforeEnd.observe(
      SESSION,
      permissionRequest('sess-q2', { background: false, persistence: 'session' }),
    );
    awaitingBeforeEnd.observe(SESSION, status('awaiting'));
    awaitingBeforeEnd.observe(SESSION, ended(1, 'end_turn'));
    expect(awaitingBeforeEnd.finalize(SESSION).violations).toEqual([]);
  });

  it('正例：极简测试只发 turn.started / turn.ended（无 session.status 帧）不误报', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, ended(1, 'end_turn'));
    expect(ledger.finalize(SESSION).violations).toEqual([]);
  });

  it('正例与边界：多回合 steer 依次闭合落 idle 不报；未全部闭合或有活跃重试时不报本码', () => {
    const multiSteer = createInvariantLedger();
    multiSteer.observe(SESSION, started(1));
    multiSteer.observe(SESSION, status('running'));
    multiSteer.observe(SESSION, started(2));
    multiSteer.observe(SESSION, ended(1, 'end_turn'));
    // 回合 2 仍打开：不能在回合 1 闭合时提前置 pendingIdleAfterNormalTurn
    expect(multiSteer.hasOpenTurns(SESSION)).toBe(true);
    multiSteer.observe(SESSION, ended(2, 'end_turn'));
    expect(multiSteer.hasOpenTurns(SESSION)).toBe(false);
    multiSteer.observe(SESSION, status('idle'));
    expect(multiSteer.finalize(SESSION).violations).toEqual([]);

    // 仍有开回合时只报 turn.open-at-finalize，不报 running-at-finalize
    const stillOpen = createInvariantLedger();
    stillOpen.observe(SESSION, started(1));
    stillOpen.observe(SESSION, status('running'));
    stillOpen.observe(SESSION, started(2));
    stillOpen.observe(SESSION, ended(1, 'end_turn'));
    expect(stillOpen.finalize(SESSION).violations.map((v) => v.code)).toEqual(['turn.open-at-finalize']);

    // 有活跃重试时不报 running-at-finalize
    const activeRetry = createInvariantLedger();
    activeRetry.observe(SESSION, started(1));
    activeRetry.observe(SESSION, status('running'));
    activeRetry.observe(SESSION, {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'r1',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 100,
      nextAt: 200,
      message: 'retry',
    });
    activeRetry.observe(SESSION, ended(1, 'error'));
    expect(activeRetry.finalize(SESSION).violations.map((v) => v.code)).toEqual([
      'turn.retry.unsettled-at-turn-end',
      'turn.retry.active-at-finalize',
    ]);
  });

  it('turn.started / reset / forget 清除 pendingIdleAfterNormalTurn；无已结束回合不报', () => {
    // 1. 回合 1 漏发 idle，但回合 2 新开后按正常取消+dispose 收尾，不得误归咎于回合 1
    const nextTurnCleared = createInvariantLedger();
    nextTurnCleared.observe(SESSION, started(1));
    nextTurnCleared.observe(SESSION, status('running'));
    nextTurnCleared.observe(SESSION, ended(1, 'end_turn'));
    nextTurnCleared.observe(SESSION, started(2));
    nextTurnCleared.observe(SESSION, ended(2, 'cancelled'));
    nextTurnCleared.observe(SESSION, status('closed', 'disposed'));
    expect(nextTurnCleared.finalize(SESSION).violations).toEqual([]);

    // 2. reset / forget 清掉 pendingIdleAfterNormalTurn
    for (const clear of ['reset', 'forget'] as const) {
      const ledger = createInvariantLedger();
      ledger.observe(SESSION, started(1));
      ledger.observe(SESSION, status('running'));
      ledger.observe(SESSION, ended(1, 'end_turn'));
      if (clear === 'reset') ledger.reset(SESSION);
      else ledger.forget(SESSION);
      expect(ledger.finalize(SESSION).violations).toEqual([]);
    }

    // 3. 仅有 status('running') 但从未有 turn.ended → 不报
    const neverEnded = createInvariantLedger();
    neverEnded.observe(SESSION, status('running'));
    expect(neverEnded.finalize(SESSION).violations).toEqual([]);
  });

  it('hasOpenTurns 只读查询：未知会话不建账、多回合与 reset/forget 语义准确', () => {
    const ledger = createInvariantLedger();
    expect(ledger.hasOpenTurns('unknown-session')).toBe(false);
    expect(ledger.stats().sessions).toBe(0);

    ledger.observe(SESSION, started(1));
    expect(ledger.hasOpenTurns(SESSION)).toBe(true);
    ledger.observe(SESSION, started(2));
    ledger.observe(SESSION, ended(1));
    expect(ledger.hasOpenTurns(SESSION)).toBe(true);
    ledger.observe(SESSION, ended(2));
    expect(ledger.hasOpenTurns(SESSION)).toBe(false);

    ledger.observe(SESSION, started(3));
    expect(ledger.hasOpenTurns(SESSION)).toBe(true);
    ledger.reset(SESSION);
    expect(ledger.hasOpenTurns(SESSION)).toBe(false);

    ledger.observe(SESSION, started(4));
    expect(ledger.hasOpenTurns(SESSION)).toBe(true);
    ledger.forget(SESSION);
    expect(ledger.hasOpenTurns(SESSION)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 全量历史快照预检：四条 runtime steer/顺序码在 test/snapshots/**（含 _archive）
// 必须零误报。任何误报都要求修规则（或确认上游格式变化后另案处理），不得豁免。
// ---------------------------------------------------------------------------

function snapshotEventArrays(): Array<{ file: string; events: EngineEvent[] }> {
  const out: Array<{ file: string; events: EngineEvent[] }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (entry.name !== 'expected.json') continue;
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        continue;
      }
      const events =
        Array.isArray(raw)
          ? raw
          : raw !== null && typeof raw === 'object' && Array.isArray((raw as { events?: unknown }).events)
            ? (raw as { events: unknown[] }).events
            : undefined;
      if (events === undefined) continue;
      if (!events.every((event) => event !== null && typeof event === 'object' && typeof (event as { type?: unknown }).type === 'string')) {
        continue;
      }
      out.push({ file: path, events: events as EngineEvent[] });
    }
  };
  walk(join(process.cwd(), 'test', 'snapshots'));
  return out;
}

describe('历史快照零误报预检（steer 四条 runtime 码）', () => {
  it('test/snapshots/**（含 _archive）逐场景观测后无 steer/顺序误报', () => {
    const snapshots = snapshotEventArrays();
    expect(snapshots.length).toBeGreaterThan(100);
    const runtimeSteerCodes = new Set([
      'steer.echo-duplicate',
      'steer.confirmed-unknown-or-stale-epoch',
      'steer.echo-after-own-turn-end',
      'turn.ended-order-inversion',
    ]);
    const failures: string[] = [];
    for (const snapshot of snapshots) {
      const ledger = createInvariantLedger({
        steerProfile: CONFIRMABLE_IN_TURN,
        retainViolations: true,
      });
      // 宿主「已受理 steer」不是 EngineEvent：历史快照里的结构完整确认帧在
      // 生产上必然先经 SessionManager.noteSteerAccepted。预检先补齐这层宿主输入，
      // 再观测事件流；这不是规则豁免（未知 id 的负例仍在单测里覆盖）。
      for (const event of snapshot.events) {
        if (event.type !== 'steer.confirmed') continue;
        if (typeof event.messageId !== 'string' || event.messageId === '') continue;
        ledger.noteSteerAccepted(SESSION, event.messageId, {
          ...(typeof event.turnId === 'number' ? { turnId: event.turnId } : {}),
        });
      }
      for (const event of snapshot.events) ledger.observe(SESSION, event);
      // 回放 driver 不调用宿主登记：未接线时必须 fail-open，确认帧本身不得误报。
      const unwired = createInvariantLedger({ steerProfile: CONFIRMABLE_IN_TURN });
      for (const event of snapshot.events) unwired.observe(SESSION, event);
      for (const ledgerToCheck of [ledger, unwired]) {
        for (const violation of ledgerToCheck.finalize(SESSION).violations) {
          // finalize 产生的 ci-only 码（turn.open 等）不在本预检范围；只看四条 runtime。
          if (!runtimeSteerCodes.has(violation.code)) continue;
          failures.push(`${snapshot.file}: ${violation.code} ${JSON.stringify(violation.detail)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// G3 时间守恒不变量：usage.timing-conservation（runtime）
// ---------------------------------------------------------------------------

describe('usage.timing-conservation（per-call 引擎耗时守恒）', () => {
  it('正向：per-call 引擎且工具耗时全已知时，串行 + 并行工具并集 + 独立审批等待守恒不报警', () => {
    let clock = 1_000;
    const ledger = createInvariantLedger({
      engine: 'omp',
      usageTimingProfile: { main: 'per-call', subagent: 'transcript-clock' },
      now: () => clock,
    });
    ledger.observe(SESSION, started(1));
    // 并行工具区间 [2_000, 6_000] 与 [3_000, 6_000] -> 并集 4_000ms（非 7_000ms）
    clock = 2_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tool-a',
      toolKind: 'execute',
      status: 'in_progress',
    });
    clock = 3_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tool-b',
      toolKind: 'read',
      status: 'in_progress',
    });
    clock = 6_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tool-a',
      status: 'completed',
    });
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tool-b',
      status: 'completed',
    });
    // 独立提问等待 [7_000, 10_000] -> 3_000ms
    clock = 7_000;
    ledger.observe(SESSION, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-standalone',
      isQuestion: true,
      title: 'Confirm',
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
    });
    clock = 10_000;
    ledger.observe(SESSION, { type: 'permission.resolved', requestId: 'q-standalone', optionId: 'yes' });
    // api 5_000 + toolUnion 4_000 + wait 3_000 = 12_000 === wall 12_000
    clock = 13_000;
    ledger.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 12_000,
      apiDurationMs: 5_000,
    });
    expect(codes(ledger)).toEqual([]);
  });

  it('反例（单位错/双计）：apiDurationMs > wallMs + 1000 即时记 usage.timing-conservation', () => {
    const ledger = createInvariantLedger({ engine: 'omp' });
    ledger.observe(SESSION, started(1));
    ledger.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 4_000,
      apiDurationMs: 6_000,
    });
    expect(codes(ledger)).toEqual(['usage.timing-conservation']);
  });

  it('反例（覆盖而非累加）：|api + toolUnion + wait - wall| 超容差即时记 usage.timing-conservation', () => {
    let clock = 0;
    const ledger = createInvariantLedger({ engine: 'pi', now: () => clock });
    ledger.observe(SESSION, started(1));
    clock = 1_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 't1',
      status: 'in_progress',
    });
    clock = 3_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 't1',
      status: 'completed',
    });
    // wall=15_000, toolUnion=2_000, api=2_000 -> residual=11_000 > max(3_000, 150)
    clock = 15_000;
    ledger.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 15_000,
      apiDurationMs: 2_000,
    });
    expect(codes(ledger)).toEqual(['usage.timing-conservation']);
  });

  it('误报抑制：非 per-call 引擎与未知工具时长回合不误报', () => {
    const claude = createInvariantLedger({
      engine: 'claude',
      usageTimingProfile: { main: 'none', subagent: 'none' },
    });
    claude.observe(SESSION, started(1));
    claude.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 2_000,
      apiDurationMs: 12_000,
    });
    expect(codes(claude)).toEqual([]);

    const unknownTool = createInvariantLedger({ engine: 'omp' });
    unknownTool.observe(SESSION, started(1));
    // 首帧即 completed -> 无开卡时刻，工具耗时未知
    unknownTool.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'instant',
      status: 'completed',
    });
    unknownTool.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 20_000,
      apiDurationMs: 3_000,
    });
    expect(codes(unknownTool)).toEqual([]);
  });

  it('不双计工具与并发阻塞审批重叠时长，且保留转后台工具的前台等待片段', () => {
    let clock = 0;
    const ledger = createInvariantLedger({ engine: 'omp', now: () => clock });
    ledger.observe(SESSION, started(1));
    // 工具 [1_000, 9_000] 与无 toolCallId 审批 [2_000, 8_000] 完全重叠 -> 并集=8_000（绝非 8_000+6_000=14_000）
    clock = 1_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bash-wait',
      toolKind: 'execute',
      status: 'in_progress',
    });
    clock = 2_000;
    ledger.observe(SESSION, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'perm-no-tcid',
      isQuestion: false,
      title: 'Approve command',
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
    });
    clock = 8_000;
    ledger.observe(SESSION, { type: 'permission.resolved', requestId: 'perm-no-tcid', optionId: 'yes' });
    // bash-wait 随后从前台转为后台 detached [1_000, 9_000] -> 前台等待 8_000 仍应计入并集
    clock = 9_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bash-wait',
      toolKind: 'execute',
      status: 'in_progress',
      content: { background: true, receipt: true },
    });
    // api 2_000 + busyUnion 8_000 = wall 10_000
    clock = 10_000;
    ledger.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 10_000,
      apiDurationMs: 2_000,
    });
    expect(codes(ledger)).toEqual([]);
  });

  it('即使存在未知/未终态工具，apiDurationMs > wallMs + 1000 仍前置触发 usage.timing-conservation', () => {
    let clock = 0;
    const ledger = createInvariantLedger({ engine: 'omp', now: () => clock });
    ledger.observe(SESSION, started(1));
    clock = 1_000;
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'instant-tool',
      status: 'completed',
    });
    clock = 4_000;
    ledger.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 4_000,
      apiDurationMs: 6_500,
    });
    expect(codes(ledger)).toEqual(['usage.timing-conservation']);
  });

  it('checkTimingDeficit=false 只检物理超界、不因合法 otherMs / 重试 / 压缩 / 错误误报', () => {
    // 生产默认（checkTimingDeficit=false）：合法 otherMs 不报错，但超界溢出照抓
    const prod = createInvariantLedger({ engine: 'omp', checkTimingDeficit: false });
    prod.observe(SESSION, started(1));
    prod.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 20_000,
      apiDurationMs: 2_000,
    });
    expect(codes(prod)).toEqual([]);

    let clock = 0;
    const prodOverflow = createInvariantLedger({ engine: 'omp', checkTimingDeficit: false, now: () => clock });
    prodOverflow.observe(SESSION, started(1));
    clock = 1_000;
    prodOverflow.observe(SESSION, { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });
    clock = 8_000;
    prodOverflow.observe(SESSION, { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    clock = 10_000;
    prodOverflow.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 10_000,
      // api(8_000) + toolUnion(7_000) = 15_000 > wall(10_000) + 3_000
      apiDurationMs: 8_000,
    });
    expect(codes(prodOverflow)).toEqual(['usage.timing-conservation']);

    // 严格模式（checkTimingDeficit=true）下也豁免带 retry / 压缩公告的回合亏空
    const retried = createInvariantLedger({ engine: 'pi', checkTimingDeficit: true });
    retried.observe(SESSION, started(1));
    retried.observe(SESSION, {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'r1',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 5_000,
      nextAt: 6_000,
      message: 'rate limit',
    });
    retried.observe(SESSION, {
      type: 'turn.retry.recovered',
      turnId: 1,
      retryId: 'r1',
      attempts: 1,
    });
    retried.observe(SESSION, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 20_000,
      apiDurationMs: 2_000,
    });
    expect(codes(retried)).toEqual([]);
  });
});
