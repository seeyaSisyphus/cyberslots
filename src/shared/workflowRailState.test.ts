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

import { computeWorkflowRailState } from './workflowRailState';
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
});
