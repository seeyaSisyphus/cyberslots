/**
 * workflowRailState 单测（共享真源 src/shared/workflowRailState.ts，双端 Rail 共用）。
 *
 * 钉的是**双端消息形状**：桌面 UnifiedMessage 的视图在 `content.workflow`，移动端
 * 远程投影（settingsProjection 的 tool_call 分支）把同一视图平铺在消息顶层
 * `msg.workflow`（content 不随帧）。2026-10-17 前只读 content.workflow，移动端
 * Rail 恒 null 不显示；桌面端 hook 又误读 meta.messages（恒空）—— 双双失守。
 *
 * 「能红」自检：把 extractWorkflowInfo 的 `?? (msg as …).workflow` 支路删掉，
 * 「移动端投影形状」一组必红。
 */

import { describe, expect, it } from 'vitest';

import {
  canDismissWorkflowRail,
  computeWorkflowRailState,
  resolveVisibleWorkflowRail,
  workflowRailSignature,
  type WorkflowRailState,
} from './workflowRailState';
import type { ToolCallStatus, UnifiedMessage, WorkflowRunView } from './types';

function wfView(name: string, status: ToolCallStatus): WorkflowRunView {
  return { name, status, agentsTotal: 3, agentsDone: 1, phases: [] } as WorkflowRunView;
}

/** 桌面形状：视图在 content.workflow。 */
function desktopMsg(id: string, status: ToolCallStatus, createdAt: number, durationMs?: number): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: `tc-${id}`,
    title: id,
    toolKind: 'workflow',
    status,
    createdAt,
    durationMs,
    content: { workflow: wfView(`wf-${id}`, status) },
  };
}

/** 移动端投影形状：视图平铺在消息顶层，无 content。 */
function mobileMsg(id: string, status: ToolCallStatus, createdAt: number): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    toolKind: 'workflow',
    status,
    createdAt,
    workflow: wfView(`wf-${id}`, status),
  } as unknown as UnifiedMessage;
}

describe('workflowRailState · 重启兜底卡', () => {
  it('兜底 Workflow 不占据运行中 Rail；真实 Workflow 保持运行', () => {
    const recovered = desktopMsg('old', 'in_progress', 100);
    if (recovered.kind !== 'tool_call') throw new Error('kind mismatch');
    recovered.content = { ...recovered.content, bgFallbackSettled: true };
    expect(computeWorkflowRailState([recovered])).toBeNull();
    expect(computeWorkflowRailState([desktopMsg('live', 'in_progress', 100)])?.selectedMessageId).toBe('live');
  });
});

/** 消息状态与聚合视图状态分叉（历史折叠缺口：卡已收口，视图仍停在在途）。 */
function divergentMsg(
  id: string,
  msgStatus: ToolCallStatus,
  viewStatus: ToolCallStatus,
  createdAt: number,
  shape: 'desktop' | 'mobile' = 'desktop',
): UnifiedMessage {
  const base = {
    kind: 'tool_call' as const,
    id,
    turnId: 1,
    toolCallId: `tc-${id}`,
    title: id,
    toolKind: 'workflow' as const,
    toolName: 'workflow',
    status: msgStatus,
    createdAt,
    durationMs: 5000,
  };
  return shape === 'desktop'
    ? ({ ...base, content: { workflow: wfView(`wf-${id}`, viewStatus) } } as UnifiedMessage)
    : ({ ...base, workflow: wfView(`wf-${id}`, viewStatus) } as unknown as UnifiedMessage);
}

describe('computeWorkflowRailState', () => {
  it('桌面形状（content.workflow）可选出', () => {
    const state = computeWorkflowRailState([desktopMsg('a', 'in_progress', Date.now() - 1000)]);
    expect(state?.selectedMessageId).toBe('a');
    expect(state?.allWorkflows[0]).toMatchObject({ name: 'wf-a', agentsTotal: 3, agentsDone: 1 });
  });

  it('移动端投影形状（顶层 msg.workflow、无 content）同样可选出', () => {
    const state = computeWorkflowRailState([mobileMsg('m', 'completed', Date.now() - 500)]);
    expect(state?.selectedMessageId).toBe('m');
    expect(state?.allWorkflows[0]?.name).toBe('wf-m');
  });

  it('无 workflow 卡 → null', () => {
    const plain = {
      kind: 'tool_call', id: 'x', turnId: 1, toolCallId: 'tc-x', title: 'x',
      toolKind: 'execute', status: 'completed', createdAt: Date.now(),
    } as UnifiedMessage;
    expect(computeWorkflowRailState([plain])).toBeNull();
    expect(computeWorkflowRailState([])).toBeNull();
  });

  it('toolKind 命中但视图缺失 → 不得冒选（null）', () => {
    const noView = {
      kind: 'tool_call', id: 'v', turnId: 1, toolCallId: 'tc-v', title: 'v',
      toolKind: 'workflow', status: 'in_progress', createdAt: Date.now(),
    } as UnifiedMessage;
    expect(computeWorkflowRailState([noView])).toBeNull();
  });

  it('选举优先级：running 胜过更新的 completed', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      desktopMsg('old-running', 'in_progress', now - 60_000),
      desktopMsg('new-done', 'completed', now - 1000),
    ]);
    expect(state?.selectedMessageId).toBe('old-running');
    expect(state?.allWorkflows).toHaveLength(2);
  });
  it('同为终态（同优先级）时，默认选举时间序最新的一个（最后一个）', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      desktopMsg('wf-first', 'completed', now - 50_000),
      desktopMsg('wf-second', 'completed', now - 20_000),
      desktopMsg('wf-latest', 'completed', now - 1000),
    ]);
    expect(state?.selectedMessageId).toBe('wf-latest');
    expect(state?.selectedIndex).toBe(2);
  });

  it('终态一律按时间取最新：旧的 canceled 不得压住更新的 completed（「能红」点）', () => {
    // 旧实现里 canceled(2) 恒优于 completed(3) —— 这一组会被选成 stale-canceled，
    // 正是用户 2026-10-19 报障的现场（Rail 钉着 4/5 取消，8/8 完成排在后面）。
    const now = Date.now();
    const state = computeWorkflowRailState([
      desktopMsg('stale-canceled', 'canceled', now - 60_000, 3_600_000),
      desktopMsg('fresh-completed', 'completed', now - 1000, 1000),
    ]);
    expect(state?.selectedMessageId).toBe('fresh-completed');
    expect(state?.selectedIndex).toBe(1);
  });

  it('终态混合（canceled / failed / completed）同样取时间最新的一条', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      desktopMsg('old-canceled', 'canceled', now - 50_000),
      desktopMsg('mid-failed', 'failed', now - 20_000),
      desktopMsg('new-completed', 'completed', now - 1000),
    ]);
    expect(state?.selectedMessageId).toBe('new-completed');
  });

  it('在途优先只让位于 running：pending 仍压过更新的终态', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      desktopMsg('queued', 'pending', now - 60_000),
      desktopMsg('done', 'completed', now - 1000),
    ]);
    expect(state?.selectedMessageId).toBe('queued');
  });

  it('proposed（计划模式下尚未执行的提案）不得盖过任何终态卡', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      desktopMsg('done', 'completed', now - 60_000),
      desktopMsg('proposal', 'proposed', now - 1000),
    ]);
    expect(state?.selectedMessageId).toBe('done');
  });

  it('混合形状（桌面 + 移动端投影）可同场选举', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      mobileMsg('m-done', 'completed', now - 2000),
      desktopMsg('d-running', 'in_progress', now - 3000),
    ]);
    expect(state?.selectedMessageId).toBe('d-running');
    expect(state?.allWorkflows.map((w) => w.messageId).sort()).toEqual(['d-running', 'm-done']);
  });

  it('终态耗时冻结为卡片 durationMs，不随墙钟增长（「能红」点）', () => {
    // 昨天被中断的卡（59 分钟实跑）：旧口径会显示「已创建 20+ 小时」。
    const state = computeWorkflowRailState([
      desktopMsg('old-canceled', 'canceled', Date.now() - 20 * 3600_000, 3_545_000),
    ]);
    expect(state?.allWorkflows[0]?.elapsedTimeMs).toBe(3_545_000);
  });

  it('在途耗时按创建至今计龄', () => {
    const created = Date.now() - 60_000;
    const state = computeWorkflowRailState([desktopMsg('live', 'in_progress', created)]);
    const elapsed = state?.allWorkflows[0]?.elapsedTimeMs ?? 0;
    expect(elapsed).toBeGreaterThanOrEqual(60_000);
    expect(elapsed).toBeLessThan(70_000);
  });

  it('列表顺序按创建时刻（时间序），不被终态运行时长带偏', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      desktopMsg('new-long', 'completed', now - 1000, 9_999_000),
      desktopMsg('old-short', 'completed', now - 5000, 1000),
    ]);
    expect(state?.allWorkflows.map((w) => w.messageId)).toEqual(['old-short', 'new-long']);
  });

  it('★ 读侧兜底：消息已取消而视图仍 in_progress → 以消息终态为准，不再抢占 Rail', () => {
    // 「能红」点：只用 workflow.status 选举（旧实现）→ stale 以 running 优先级 0
    // 压过更新的 completed，Rail 永久钉在这张已收口的旧卡上。
    const now = Date.now();
    const state = computeWorkflowRailState([
      divergentMsg('stale', 'canceled', 'in_progress', now - 60_000),
      desktopMsg('fresh', 'completed', now - 1000),
    ]);
    expect(state?.allWorkflows.find((w) => w.messageId === 'stale')?.status).toBe('canceled');
    expect(state?.selectedMessageId).toBe('fresh');
  });

  it('★ 读侧兜底：消息 completed / failed 同样按终态计（含移动端投影形状）', () => {
    const now = Date.now();
    const done = computeWorkflowRailState([divergentMsg('m-done', 'completed', 'in_progress', now - 1000, 'mobile')]);
    expect(done?.allWorkflows[0]?.status).toBe('completed');
    const failed = computeWorkflowRailState([divergentMsg('m-failed', 'failed', 'in_progress', now - 1000)]);
    expect(failed?.allWorkflows[0]?.status).toBe('failed');
  });

  it('在途消息 + 在途视图仍按 running 计（读侧兜底不得误伤后台 run）', () => {
    const now = Date.now();
    const state = computeWorkflowRailState([
      divergentMsg('live', 'in_progress', 'in_progress', now - 60_000),
      desktopMsg('fresh', 'completed', now - 1000),
    ]);
    expect(state?.allWorkflows.find((w) => w.messageId === 'live')?.status).toBe('in_progress');
    expect(state?.selectedMessageId).toBe('live');
  });
});

describe('workflowRailSignature / resolveVisibleWorkflowRail（行条隐藏签名）', () => {
  /** 可控成员进度的候选消息（签名只认这些态势字段）。 */
  function progressMsg(done: number, total: number, status: ToolCallStatus = 'in_progress') {
    return {
      kind: 'tool_call',
      id: 'live',
      toolKind: 'workflow',
      status,
      createdAt: 1000,
      content: {
        workflow: { name: 'wf-live', status, agentsTotal: total, agentsDone: done, phases: [] },
      },
    };
  }

  it('签名不含耗时：只改 elapsedTimeMs 的同一态势必须同签名（否则隐藏后下一拍就复活）', () => {
    // 「能红」点：直接喂纯函数两个只差 elapsedTimeMs 的 state —— 若签名掺了耗时，
    // 本条立刻红。旧用例在同一毫秒内跑两次 compute，掺了耗时也照样绿（review P1）。
    const base: Omit<WorkflowRailState, 'signature'> = {
      selectedMessageId: 'live',
      selectedIndex: 0,
      allWorkflows: [
        {
          messageId: 'live',
          name: 'wf-live',
          status: 'in_progress',
          agentsTotal: 3,
          agentsDone: 1,
          phaseCount: 0,
          elapsedTimeMs: 1_000,
        },
      ],
    };
    const later: Omit<WorkflowRailState, 'signature'> = {
      ...base,
      allWorkflows: [{ ...base.allWorkflows[0]!, elapsedTimeMs: 5_000 }],
    };
    expect(workflowRailSignature(base)).toBe(workflowRailSignature(later));
  });

  it('成员进度推进 → 签名变化（隐藏后自动重现）', () => {
    const before = computeWorkflowRailState([progressMsg(1, 3)])?.signature;
    const after = computeWorkflowRailState([progressMsg(2, 3)])?.signature;
    expect(before).toBeTruthy();
    expect(after).not.toBe(before);
  });

  it('新增一场工作流（哪怕已终态）→ 签名变化', () => {
    const single = computeWorkflowRailState([desktopMsg('wf-a', 'completed', 1000)])?.signature;
    const two = computeWorkflowRailState([
      desktopMsg('wf-a', 'completed', 1000),
      desktopMsg('wf-b', 'completed', 2000),
    ])?.signature;
    expect(single).toBeTruthy();
    expect(two).not.toBe(single);
  });

  it('向上翻历史前插更旧工作流 → 签名不变（不得无进展重现）', () => {
    // 「能红」点：签名若用 `allWorkflows.length`，前插更旧窗口会改变长度 → 本条红。
    const onlyNewest = computeWorkflowRailState([desktopMsg('wf-a', 'completed', 2000)])?.signature;
    const withOlder = computeWorkflowRailState([
      desktopMsg('wf-older', 'completed', 1000),
      desktopMsg('wf-a', 'completed', 2000),
    ])?.signature;
    expect(onlyNewest).toBeTruthy();
    expect(withOlder).toBe(onlyNewest);
  });

  it('pending 起跑为 in_progress → 签名变化（排队中可隐藏，起跑后自动重现）', () => {
    // 「能红」点：签名若漏掉 status，pending / in_progress 都在 active 集合里，
    // 两者签名会相同，本条红。
    const pending = computeWorkflowRailState([progressMsg(1, 3, 'pending')])?.signature;
    const running = computeWorkflowRailState([progressMsg(1, 3, 'in_progress')])?.signature;
    expect(pending).toBeTruthy();
    expect(running).not.toBe(pending);
  });

  it('选中项从在途收口为终态 → 签名变化', () => {
    const running = computeWorkflowRailState([progressMsg(1, 3)])?.signature;
    const done = computeWorkflowRailState([progressMsg(1, 3, 'completed')])?.signature;
    expect(running).toBeTruthy();
    expect(done).not.toBe(running);
  });

  it('可见性：未隐藏 → 可见；隐藏签名一致 → 隐藏；态势真变化 → 自动重现', () => {
    const state = computeWorkflowRailState([progressMsg(1, 3)]);
    expect(state).not.toBeNull();
    expect(resolveVisibleWorkflowRail(state, undefined)).toBe(state);
    expect(resolveVisibleWorkflowRail(state, state!.signature)).toBeNull();
    expect(resolveVisibleWorkflowRail(state, 'stale-signature')).toBe(state);
    expect(resolveVisibleWorkflowRail(null, undefined)).toBeNull();
  });

  it('隐藏准入：有 in_progress 工作流时不可隐藏；终态 / 排队中可隐藏', () => {
    // 「能红」点：把判据写成「有任意工作流就不可隐藏」→ 终态断言红；
    // 写成恒 true → in_progress 断言红。
    expect(canDismissWorkflowRail(computeWorkflowRailState([progressMsg(1, 3)])!)).toBe(false);
    expect(canDismissWorkflowRail(computeWorkflowRailState([progressMsg(1, 3, 'completed')])!)).toBe(true);
    expect(canDismissWorkflowRail(computeWorkflowRailState([progressMsg(1, 3, 'pending')])!)).toBe(true);
  });

  it('隐藏准入：任一工作流 in_progress 即不可隐藏（多工作流 .some 语义）', () => {
    // 「能红」点：把 `.some` 写成 `.every`（或只看单个元素）→ 混合集合断言红。
    const doneFirst = computeWorkflowRailState([
      desktopMsg('done', 'completed', 1000),
      desktopMsg('live', 'in_progress', 2000),
    ])!;
    expect(canDismissWorkflowRail(doneFirst)).toBe(false);
    const liveFirst = computeWorkflowRailState([
      desktopMsg('live', 'in_progress', 1000),
      desktopMsg('done', 'completed', 2000),
    ])!;
    expect(canDismissWorkflowRail(liveFirst)).toBe(false);
  });
});
