/**
 * 赛马「交卷」判据回归锚点（2026-09-29 事故）。
 *
 * 事故：执行者会话（claude）被进程重启打断后，下次 spawn 走 `--resume`，CLI 把
 * 「被打断那一轮」的 result **重放**一遍 —— durationMs 仅 22~31ms、usage 全零、
 * 且该回合没有任何 assistant/stream_event 帧。2s 静默窗在重放帧后照常到点，
 * 编排器据此判「执行者已交卷」→ 推进审计 → 审计拿到空改动摘要判 FAIL → 进修复
 * 回环时执行者的**真回合正在跑** → 自动发送门拒绝 → 整场赛马卡在 repairing。
 *
 * 判据 `isNoOpTurnEnd` 是「这帧像不像重放」的单一实现：真回合哪怕只回一句
 * 「无需改动」也是秒级且有 token 的；重放帧两条都占。两条同时成立才算空转。
 */

import { describe, expect, it, vi } from 'vitest';

import { isNoOpTurnEnd, RaceManager } from './RaceManager';
import type { RaceGroup } from '@shared/race';

describe('isNoOpTurnEnd（--resume 重放帧判据）', () => {
  it('★ 事故实测签名：零 usage + 22~31ms → 判为空转（不得当交卷）', () => {
    // 真机取样：turn 2/4/6/8 的 durationMs 分别为 31/28/24/22，usage 全缺。
    for (const ms of [22, 24, 28, 31]) {
      expect(isNoOpTurnEnd(undefined, ms)).toBe(true);
    }
  });

  it('★ 有 token 的短回合不算空转（真·空回合也要正常交卷）', () => {
    expect(isNoOpTurnEnd({ inputTokens: 1200, outputTokens: 8 }, 900)).toBe(false);
    // 缓存命中也是真消耗（claude 的 cachedInputTokens 是上行子集）。
    expect(isNoOpTurnEnd({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 5000 }, 300)).toBe(false);
  });

  it('★ 零 usage 但耗时不短的回合不算空转（慢引擎的空产出是真失败，不该多等）', () => {
    expect(isNoOpTurnEnd(undefined, 1_000)).toBe(false);
    expect(isNoOpTurnEnd({ inputTokens: 0, outputTokens: 0 }, 3_815_941)).toBe(false);
  });

  it('usage 对象存在但全零 = 与缺席同判（mergeHeldUsage 的零值编码）', () => {
    expect(isNoOpTurnEnd({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, 25)).toBe(true);
  });

  // ★ 审核 A6/B6 指出的误伤：omp 的 closeBackgroundTurn 发的 turn.ended
  // **既无 usage 也无 durationMs**，而那是「异步子代理结果接续」这一正常信号
  // （经 unmarkBgDrain 释放挂起）。旧判据 `(durationMs ?? 0) < 1000` 把它当空转
  // → omp 每次 drain 释放都白等一个 SETTLE_VERIFY_MS。重放帧实测恒带 durationMs
  // （22~31ms），故要求 durationMs 存在不会漏判。
  it('★ durationMs 缺席不算空转（omp 后台回合不带该字段，不得误伤）', () => {
    expect(isNoOpTurnEnd(undefined, undefined)).toBe(false);
    expect(isNoOpTurnEnd({ inputTokens: 0, outputTokens: 0 }, undefined)).toBe(false);
  });
});

describe('reconcileDoneRaceCards 冷消息读取', () => {
  it('启动结果卡对账走 getMessagesAsync，不在投递链外同步冷读', async () => {
    const manager = Object.create(RaceManager.prototype) as RaceManager;
    const getMessagesAsync = vi.fn(async () => []);
    const getMessages = vi.fn(() => {
      throw new Error('sync cold read forbidden');
    });
    const deliverPassiveRaceResultCard = vi.fn(async () => undefined);
    Reflect.set(manager, 'deletingHosts', new Set());
    Reflect.set(manager, 'deliveryChains', new Map());
    Reflect.set(manager, 'orchestrator', { recordDeliveryReceipt: vi.fn() });
    Reflect.set(manager, 'sessions', {
      hasSession: () => true,
      getMessages,
      getMessagesAsync,
      deliverPassiveRaceResultCard,
    });
    const group = {
      id: 'race-cold-card',
      parentSessionId: 'host-cold-card',
      stage: 'done',
      sessions: {},
      roles: {},
      finalPlanVersion: 0,
      repairRound: 0,
      delivered: false,
      prompt: 'synthetic',
    } as unknown as RaceGroup;

    Reflect.get(manager, 'reconcileDoneRaceCards').call(manager, [group]);
    await vi.waitFor(() => expect(deliverPassiveRaceResultCard).toHaveBeenCalledTimes(1));

    expect(getMessagesAsync).toHaveBeenCalledWith('host-cold-card');
    expect(getMessages).not.toHaveBeenCalled();
  });
});
