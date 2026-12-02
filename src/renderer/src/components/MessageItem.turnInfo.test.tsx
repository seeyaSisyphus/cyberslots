/**
 * @vitest-environment jsdom
 *
 * 桌面端「回答信息 tip」新增 4 行单回合指标（API 调用次数 / LLM 执行时间 /
 * 工具调用次数 / 工具调用耗时）的回归锚点：
 *  ① 走 MessageList 完整管线（messages → summarizeTurnMetrics → MessageItem tip）：
 *     带 apiDurationMs 与两张工具卡耗时的 turn_end 在 tip 里逐行钉值；
 *  ② estimatedCalls → 调用次数带 `≈` 前缀；
 *  ③ llmMs/toolMs 缺省（老数据不可拆分）→ 对应值为 `—`。
 *
 * 「能红」自检（2026-10-06 实测）：临时把 MessageItem.tsx 里
 * `fmtInt(turnMetrics.calls)` 改成常量 `'999'`（并前置 SELFTEST-BREAK 标记）
 * 后重跑本文件 —— 4 条里 2 条失败：用例 ①「API 调用次数」期望 '4' 实得
 * '≈ 999'，用例 ② 期望 '≈ 7' 实得 '≈ 999'；还原实现后 4/4 全绿。
 * 故用例 ① 必须从 MessageList 进：只渲染 MessageItem 外壳证伪不了
 * 「管线把 turnMetrics 传没传下来」这一类缺陷。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageItem from './MessageItem';
import MessageList from './MessageList';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';
import type { TurnMetrics } from '../../../shared/usageSummary';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  // tip 标签走 i18n；钉死 zh 以免测试机语言漂移。
  useChatStore.setState({ settings: { language: 'zh' } } as never);
  // MessageList 会拉单条回答费用（与本用例无关，缺了会抛）。
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    turnUsageCosts: vi.fn(async () => []),
  };
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
});

/** 冲掉 MessageList 里 turnUsageCosts 的微任务续体。 */
async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

function user(id: string, turnId: number, createdAt: number): UnifiedMessage {
  return { kind: 'user', id, turnId, text: 'q', createdAt } as UnifiedMessage;
}

function tool(id: string, turnId: number, durationMs: number, createdAt: number): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId,
    toolCallId: id,
    title: 'tool',
    toolKind: 'other',
    status: 'completed',
    durationMs,
    createdAt,
  } as UnifiedMessage;
}

function turnEnd(
  id: string,
  turnId: number,
  usage: { inputTokens?: number; outputTokens?: number; apiCalls?: number },
  opts: { durationMs?: number; apiDurationMs?: number; createdAt?: number } = {},
): UnifiedMessage {
  return {
    kind: 'turn_end',
    id,
    turnId,
    stopReason: 'end_turn',
    usage,
    durationMs: opts.durationMs,
    apiDurationMs: opts.apiDurationMs,
    createdAt: opts.createdAt ?? 2000,
  } as UnifiedMessage;
}

/** 打开回答信息 tip：ⓘ 按钮是 hover/focus 驱动，focusin 与 onFocus 同源。 */
async function openInfo(): Promise<void> {
  const btn = host.querySelector('button[aria-label="回答信息"]');
  expect(btn, 'ⓘ 按钮未渲染').toBeTruthy();
  await act(async () => {
    btn!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  });
}

/** tip 内两列 grid 逐行取值（label → value），避免「页面上某处出现过」的假绿。 */
function infoRows(): Record<string, string> {
  const grid = host.querySelector('div[class*="grid-cols-[auto_1fr]"]');
  expect(grid, '回答信息小卡未渲染').toBeTruthy();
  const spans = Array.from(grid!.querySelectorAll(':scope > span'));
  const rows: Record<string, string> = {};
  for (let i = 0; i + 1 < spans.length; i += 2) {
    rows[spans[i]!.textContent ?? ''] = spans[i + 1]!.textContent ?? '';
  }
  return rows;
}

describe('桌面端回答信息 tip 的单回合指标行', () => {
  it('MessageList 管线：2 张并行工具卡 + apiDuration 的 turn_end → 工具取实测并集且 4 行指标逐行钉值', async () => {
    const messages: UnifiedMessage[] = [
      user('u1', 1, 1000),
      tool('tc1', 1, 20_000, 1100),
      tool('tc2', 1, 10_000, 1200),
      turnEnd(
        'te1',
        1,
        { inputTokens: 100, outputTokens: 50, apiCalls: 4 },
        { durationMs: 60_000, apiDurationMs: 25_000, createdAt: 61_000 },
      ),
    ];
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={messages} />);
    });
    await flush();
    await openInfo();

    const rows = infoRows();
    expect(rows['API 调用次数']).toBe('4');
    expect(rows['LLM 执行时间']).toBe('25s');
    expect(rows['工具调用次数']).toBe('2');
    expect(rows['工具调用耗时']).toBe('20s'); // 实测区间并集 [1100, 21100]，不再反推 wall-llm=35s
  });

  it('estimatedCalls → 调用次数带 `≈` 前缀', async () => {
    const metrics: TurnMetrics = { calls: 7, estimatedCalls: true, toolCalls: 2 };
    await act(async () => {
      root.render(
        <MessageItem
          msg={turnEnd('te2', 1, { inputTokens: 100, outputTokens: 50 })}
          sessionId="s1"
          turnMetrics={metrics}
        />,
      );
    });
    await openInfo();

    const rows = infoRows();
    expect(rows['API 调用次数']).toBe('≈ 7');
    expect(rows['工具调用次数']).toBe('2');
  });

  it('llmMs/toolMs 缺省（老数据不可拆分）→ 对应值为 `—`', async () => {
    const metrics: TurnMetrics = { calls: 2, estimatedCalls: true, toolCalls: 1 };
    await act(async () => {
      root.render(
        <MessageItem
          msg={turnEnd('te3', 1, { inputTokens: 100, outputTokens: 50 })}
          sessionId="s1"
          turnMetrics={metrics}
        />,
      );
    });
    await openInfo();

    const rows = infoRows();
    expect(rows['LLM 执行时间']).toBe('—');
    expect(rows['工具调用耗时']).toBe('—');
  });

  it('无 token / 无用时 / 无费用但仍有指标时，统计行照常渲染（ⓘ tip 可达）', async () => {
    // 可达性回归：早退条件若只判 parts.length，无 token 的回合（如 kimi ACP 近似行）
    // 整行不渲染 → 新指标一条都看不到。
    const metrics: TurnMetrics = { calls: 3, estimatedCalls: true, toolCalls: 0 };
    await act(async () => {
      root.render(
        <MessageItem msg={turnEnd('te5', 1, {})} sessionId="s1" turnMetrics={metrics} />,
      );
    });
    await openInfo();

    const rows = infoRows();
    expect(rows['API 调用次数']).toBe('≈ 3');
    expect(rows['工具调用次数']).toBe('0');
  });

  it('不传 turnMetrics → 新 4 行完全不渲染（回归保护）', async () => {
    await act(async () => {
      root.render(
        <MessageItem
          msg={turnEnd('te4', 1, { inputTokens: 100, outputTokens: 50 })}
          sessionId="s1"
        />,
      );
    });
    await openInfo();

    const rows = infoRows();
    expect(rows['API 调用次数']).toBeUndefined();
    expect(rows['LLM 执行时间']).toBeUndefined();
    expect(rows['工具调用次数']).toBeUndefined();
    expect(rows['工具调用耗时']).toBeUndefined();
  });
});
