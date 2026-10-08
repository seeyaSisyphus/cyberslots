/**
 * dsh 回合看门狗「正交在途判据」接线回归（契约 247）—— 真实链路：原始 wire 帧经
 * `normalizeFollowItem` 归一化后直灌适配器，不打桩协议面。
 *
 * 事故（2026-10-03 真机实证）：dsh `workflow` 工具的父回合**阻塞等 `run.result`**，
 * 扇出 4 个子代理期间父会话零 follow 事件 → 看门狗按「30 分钟墙钟静默」判僵死 →
 * 发 `session/cancel` → 工具 `exec.signal` 桥接 `run.cancel()` → 非 completed 结束
 * 原因一律 throw → 整场 run 作废（两张卡落 `canceled`，72 分钟工作白费）。
 *
 * 修法（契约 247）：墙钟之外并列**正交在途判据**，本文件钉住 dsh 侧两条接线 ——
 *  ① 在途工具账：`tool/call` 入账、`tool/result` **无条件**出账（早退分支之前）；
 *  ② workflow run 本体：`run-start` 入账、`run-end` 出账（后台模式 tool/result 会
 *     在 run 开跑时即返回，只靠①盖不住 run 的整段生命周期）。
 *
 * 「能红」自检：摘掉任一条入账/出账接线，对应断言即转红（见各用例注释）。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';

function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

const adapters: DshAdapter[] = [];

interface Harness {
  feed: (frame: Record<string, unknown>) => void;
  /** 看门狗在途账（适配器内部单例；只读计数用于接线断言）。 */
  inFlight: () => number;
  /** 置取消态（直接写私有位；cancel() 需 sessionID，测试里未 start 故直写）——
   *  钉「出账/入账钉在早退分支之前」的位置用。 */
  setCancelled: () => void;
}

function makeAdapter(): Harness {
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    {
      conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
      onCatalogSignal: () => () => {},
      subscribeSubagent: () => () => undefined,
    } as never,
    (_e: EngineEvent) => undefined,
  );
  adapters.push(adapter);
  const wd = (adapter as unknown as { turnWatchdog: { inFlightCount(): number } }).turnWatchdog;
  return {
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) (adapter as unknown as { onEvent: (e: unknown) => void }).onEvent(evt);
    },
    inFlight: () => wd.inFlightCount(),
    setCancelled: () => {
      (adapter as unknown as { cancelRequested: boolean }).cancelRequested = true;
    },
  };
}

/** v4 工具调用帧。 */
function toolCall(seq: number, callId: string, name: string): Record<string, unknown> {
  return wire('tool/call', seq, {
    turn: 1,
    step: 1,
    callId,
    name,
    arguments: JSON.stringify({ meta: { name: 'audit', description: 'd' }, script: 'return 1' }),
  });
}

/** v4 工具结果帧（callId 只挂 message）。 */
function resultFrame(seq: number, callId: string, text: string, isError = false): Record<string, unknown> {
  return wire('tool/result', seq, {
    turn: 1,
    step: 1,
    message: {
      id: `res-${seq}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError,
    },
  });
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

describe('dsh 看门狗正交在途判据（契约 247）', () => {
  it('★ 在途工具账：tool/call 入账、tool/result 出账（长前台工具不再被墙钟误杀）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    expect(h.inFlight(), '回合起点应为空账').toBe(0);

    h.feed(toolCall(2, 'call-long', 'pwsh'));
    // 摘掉 holdTool 接线 → 此断言转红（已实测）；入账是「长前台工具不被墙钟误杀」的唯一来源。
    expect(h.inFlight(), 'tool/call 必须入在途账（摘掉此接线 → 长工具被误杀）').toBe(1);

    // 工具仍在跑：期间零 follow 事件也不判死（判据在 TurnWatchdog，本处只钉账）。
    h.feed(resultFrame(3, 'call-long', 'done'));
    expect(h.inFlight(), 'tool/result 必须出账').toBe(0);
  });

  it('★ 出账钉在早退分支之前：取消中的迟到结果同样出账（防永久泄漏）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(toolCall(2, 'call-late', 'pwsh'));
    expect(h.inFlight()).toBe(1);

    // 用户/看门狗取消：看门狗仍武装（cancel() 不 disarm —— 收尾靠 turn/end），
    // 此时到达的 tool/result 会被 `if (… || this.cancelRequested) return` 早退拦下。
    // 出账必须发生在那条 return **之前**；若把 releaseTool 挪到它之后，此断言转红。
    h.setCancelled();
    h.feed(resultFrame(4, 'call-late', 'late'));
    expect(h.inFlight(), '早退分支前必须无条件出账（漏一次即永久让位）').toBe(0);
  });

  it('★ workflow run 本体入账：run-start → run-end 全程在途（后台模式 tool/result 早回也盖得住）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(toolCall(2, 'call-wf', 'workflow'));
    expect(h.inFlight()).toBe(1);

    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R1', name: 'audit' }));
    expect(h.inFlight(), 'run-start 必须另入 run 本体账').toBe(2);

    // 后台模式：工具结果在 run 开跑时即返回（"started in the background…"），
    // 工具账清空，但 run 本体账必须仍在 —— 否则 run 后台长跑期间零父流事件，
    // 又回到墙钟误杀（这正是 2026-10-03 实测的形态）。
    h.feed(resultFrame(4, 'call-wf', 'started in the background as job workflow-1'));
    expect(h.inFlight(), '后台回执后 run 本体账必须仍在（只靠工具账盖不住）').toBe(1);

    h.feed(wire('tool-workflow/run-end', 5, { runId: 'R1', stopReason: 'completed' }));
    expect(h.inFlight(), 'run-end 必须出账').toBe(0);
  });

  it('★ 绝对上界兜底：在途账泄漏时仍有尽头（看门狗按 maxHold 照常火灾）', () => {
    // 账泄漏/工具真僵死的唯一保险：TurnWatchdog 的绝对上界（6h 自首次在途）。
    // 本用例只钉「上界判据挂在真实在途状态上」——具体时序在 turnWatchdog.test.ts。
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(toolCall(2, 'call-stuck', 'pwsh'));
    expect(h.inFlight(), '在途账非空 = 看门狗进入让位模式（有上界兜底，绝不无限让位）').toBe(1);
    // 收尾 disarm 必须清账（否则跨回合残留 → 下一回合开局即让位）。
    h.feed(wire('turn/end', 3, { turn: 1, reason: 'completed' }));
    expect(h.inFlight(), '回合收尾必须清在途账（防跨回合残留）').toBe(0);
  });

  it('★ run-end 出账先于早退：unmapped run（跨代重建）同样出账，不泄漏', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(toolCall(2, 'call-wf2', 'workflow'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R2', name: 'audit' }));
    expect(h.inFlight()).toBe(2);

    // 跨代重建：run-start 是过去事件不再重投 → run-end 找不到映射（早退路径），
    // 但出账必须已发生（若 releaseTool 放在 unmapped 早退之后，此断言转红）。
    h.feed(wire('tool-workflow/run-end', 4, { runId: 'R2', stopReason: 'completed' }));
    expect(h.inFlight(), 'unmapped run-end 同样必须出账').toBe(1); // 工具账仍在（结果未回）

    h.feed(resultFrame(5, 'call-wf2', 'done'));
    expect(h.inFlight()).toBe(0);
  });
});
