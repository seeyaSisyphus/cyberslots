/**
 * dsh turn/end 终止原因映射回归。
 *
 * 0.2.x 起 `TurnEndReasonMap` 多了 `forked`：只由 **fork 种子收口**写入
 * （源会话在 fork 边界仍未收尾的回合，见 dsh `session/src/fork.ts`），实时
 * 回合永不发它。它若落进 `stopReasonOf` 的 default 分支，每次 fork 会话回放
 * 都会记一条 `turn/end:unknown-reason` —— 真实协议漂移反而被噪声淹没。
 *
 * 走**真实 wire 帧 → normalizeFollowItem → stopReasonOf** 的链路；对照用例
 * 用未登记原因（真漂移）证明「不记审计」那条断言不是空断言。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PermissionMode } from '@shared/types';

import { compatAudit } from '../compatAudit';
import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem, type DshNormalizedEvent } from './protocol';

const adapters: DshAdapter[] = [];

/** 原始 SessionWireEvent 帧（`{type:'event', event:{type, seq, time, data}}`）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

function makeAdapter(): DshAdapter {
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    () => undefined,
  );
  adapters.push(adapter);
  return adapter;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const a of adapters.splice(0)) void a.dispose();
});

/** 直达私有判据（与同目录其余 DshAdapter 单测同一接缝写法）。 */
function stopReason(adapter: DshAdapter, evt: DshNormalizedEvent): string {
  return (
    adapter as unknown as {
      stopReasonOf: (e: Extract<DshNormalizedEvent, { kind: 'turnEnd' }>) => string;
    }
  ).stopReasonOf(evt as never);
}

function turnEnd(seq: number, reason: unknown): DshNormalizedEvent | null {
  return normalizeFollowItem('app-ses1', wire('turn/end', seq, { turn: 1, reason }));
}

describe('dsh turn/end 原因映射', () => {
  it('★ forked（fork 种子收口）按正常收尾，且不记 unknown-reason 审计', () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const evt = turnEnd(2, { kind: 'forked' });
    expect(evt).toMatchObject({ kind: 'turnEnd', reason: 'forked' });

    expect(stopReason(makeAdapter(), evt!)).toBe('end_turn');
    expect(audit.mock.calls.some(([, , detail]) => detail === 'turn/end:unknown-reason')).toBe(false);
  });

  it('对照：未登记的终止原因仍按正常收尾但必须记审计（证明上一条不是空断言）', () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const evt = turnEnd(2, { kind: 'ghost' });
    expect(evt).toMatchObject({ kind: 'turnEnd', reason: 'unknown' });

    expect(stopReason(makeAdapter(), evt!)).toBe('end_turn');
    expect(audit).toHaveBeenCalledWith('dsh', 'unknown-event', 'turn/end:unknown-reason', expect.anything());
  });

  it('前序回合已报错时 forked 仍判 error（不把失败洗成正常完成）', () => {
    const adapter = makeAdapter();
    // 种子里先出现一条失败回合（errorMessage 置位 turnHadError），随后的 forked
    // 收口必须沿用失败语义；改成恒 end_turn 即让这条用例红。
    const errored = turnEnd(1, { kind: 'error', error: { message: 'provider exploded' } });
    expect(errored).toMatchObject({ kind: 'turnEnd', reason: 'error' });
    (adapter as unknown as { onEvent: (e: DshNormalizedEvent) => void }).onEvent(errored!);

    const evt = turnEnd(2, { kind: 'forked' });
    expect(evt).toMatchObject({ kind: 'turnEnd', reason: 'forked' });
    expect(stopReason(adapter, evt!)).toBe('error');
  });
});
