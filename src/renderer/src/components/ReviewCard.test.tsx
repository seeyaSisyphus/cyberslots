/**
 * @vitest-environment jsdom
 *
 * 桌面端代码评审卡（ReviewCard）接线与交互回归锚点：
 *  ① `toolKind='review'` 必须分派到 ReviewCard（删掉分派会落回 ToolLine，卡头/条目消失）；
 *  ② 条数、level、CONFIRMED/PLAUSIBLE 计数可见；
 *  ③ 点摘要展开 failure_scenario；默认 5 条 + `+N more`；
 *  ④ work 会话里点 `file:line` 走 `requestChangePreview`；
 *  ⑤ 空清单如实显示「未发现问题」。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolCallItem } from './MessageItem';
import type { ReviewFinding, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';

type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

const roots: Array<{ root: ReturnType<typeof createRoot>; host: HTMLDivElement }> = [];

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    file: 'src/main/foo.ts',
    line: 42,
    summary: '并发 flush 时 map 未加锁',
    shortSummary: '并发竞态',
    failureScenario: '两个会话同时 flush → 后者覆盖前者',
    category: 'correctness',
    verdict: 'CONFIRMED',
    ...overrides,
  };
}

function toolMsg(overrides: Partial<ToolMsg> = {}): ToolMsg {
  return {
    id: 'm-review',
    turnId: 1,
    kind: 'tool_call',
    toolCallId: 'tu-review',
    toolKind: 'review',
    toolName: 'ReportFindings',
    title: '2 findings',
    status: 'completed',
    createdAt: 1,
    content: { findings: { level: 'high', items: [finding(), finding({ line: 7, verdict: 'PLAUSIBLE', summary: '空数组 reduce 初值缺失' })] } },
    ...overrides,
  } as ToolMsg;
}

function render(msg: ToolMsg, sessionId = 's-work'): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push({ root, host });
  act(() => {
    root.render(<ToolCallItem msg={msg} sessionId={sessionId} />);
  });
  return host;
}

beforeEach(() => {
  useChatStore.setState({
    settings: { language: 'zh' },
    sessions: [{ id: 's-work', chatMode: 'work' }],
    requestChangePreview: vi.fn(),
  } as never);
});

afterEach(() => {
  for (const { root, host } of roots.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

describe('桌面端代码评审卡', () => {
  it('重启兜底评审卡不转圈，状态未知与说明可达', () => {
    const host = render(toolMsg({ status: 'in_progress', content: { bgFallbackSettled: true } }));
    expect(host.textContent).toContain('状态未知');
    expect(host.textContent).toContain('已按回合结束兜底收尾');
    expect(host.querySelector('svg[aria-label="loading"]')).toBeNull();
  });

  it('toolKind=review 渲染 ReviewCard：卡头/条数/level/验证计数可见', () => {
    const host = render(toolMsg());
    expect(host.textContent).toContain('代码评审');
    expect(host.textContent).toContain('2 条发现');
    expect(host.textContent).toContain('high');
    expect(host.textContent).toContain('1 已确认');
    expect(host.textContent).toContain('1 待确认');
    expect(host.textContent).toContain('src/main/foo.ts:42');
  });

  it('点摘要展开失败场景全文', () => {
    const host = render(toolMsg());
    expect(host.textContent).not.toContain('两个会话同时 flush');
    const summary = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('并发竞态'));
    expect(summary).toBeTruthy();
    act(() => summary!.click());
    expect(host.textContent).toContain('两个会话同时 flush');
  });

  it('默认只展示 5 条，其余走「还有 N 条」', () => {
    const items = Array.from({ length: 7 }, (_, i) => finding({ file: `src/f${i}.ts`, line: i + 1 }));
    const host = render(toolMsg({ content: { findings: { items } } }));
    expect(host.textContent).toContain('src/f4.ts:5');
    expect(host.textContent).not.toContain('src/f5.ts:6');
    expect(host.textContent).toContain('还有 2 条');
    const more = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('还有 2 条'));
    act(() => more!.click());
    expect(host.textContent).toContain('src/f5.ts:6');
  });

  it('work 会话点 file:line 打开变更面板并透传行号', () => {
    const host = render(toolMsg());
    const fileBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'src/main/foo.ts:42');
    expect(fileBtn).toBeTruthy();
    act(() => fileBtn!.click());
    expect(useChatStore.getState().requestChangePreview).toHaveBeenCalledWith('s-work', 'src/main/foo.ts', 42);
  });

  it('空清单如实显示「未发现问题」', () => {
    const host = render(toolMsg({ content: { findings: { items: [] } } }));
    expect(host.textContent).toContain('未发现问题');
    expect(host.textContent).toContain('0 条发现');
  });
});
