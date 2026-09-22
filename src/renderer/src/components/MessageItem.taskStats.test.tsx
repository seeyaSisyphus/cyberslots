/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理卡（TaskCard）性能指标耗时格式化契约：
 *  ① <60s 显示精确秒数（如 2300ms -> '2.3s'）；
 *  ② >=60s 格式化为分秒展示（如 1560300ms -> '26m 0s'），消除四位数大裸秒歧义（如 1560.3s）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../shared/types';

function createSubagentTaskMsg(durationMs: number): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-stats-1',
    turnId: 1,
    toolCallId: 'tc-stats',
    title: '审计代码',
    toolName: 'task',
    toolKind: 'task',
    status: 'completed',
    createdAt: 1,
    content: {
      text: '审计完毕',
      progress: { line: '' },
      subagent: {
        stats: {
          totalTokens: 132400,
          totalDurationMs: durationMs,
          totalToolUseCount: 85,
        },
      },
    },
  } as unknown as UnifiedMessage;
}

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

async function expand(el: HTMLElement): Promise<void> {
  const btn = el.querySelector('button');
  await act(async () => {
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('桌面端子代理卡：性能指标耗时格式化', () => {
  it('耗时小于60秒时展示精确秒数', async () => {
    const el = await render(createSubagentTaskMsg(2300));
    await expand(el);
    expect(el.textContent).toContain('2.3s');
    expect(el.textContent).toContain('85 tools');
  });

  it('耗时超过60秒时转成分秒展示（如 1560.3s -> 26m 0s），消除裸秒', async () => {
    const el = await render(createSubagentTaskMsg(1560300));
    await expand(el);
    expect(el.textContent).toContain('26m 0s');
    expect(el.textContent).not.toContain('1560.3s');
    expect(el.textContent).toContain('85 tools');
  });
});
