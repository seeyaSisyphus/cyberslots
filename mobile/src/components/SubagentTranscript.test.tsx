/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubagentTranscript, SubagentTranscriptSheet } from './SubagentTranscript';
import type { RemoteTranscriptEntry } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;
let height: number;
let top: number;

const TEST_ENTRIES: RemoteTranscriptEntry[] = [
  { seq: 1, kind: 'think', text: 'thinking...', ts: 1 },
  { seq: 2, kind: 'text', text: 'doing work...', ts: 2 },
  { seq: 3, kind: 'text', text: 'more content to scroll...', ts: 3 },
];

beforeEach(() => {
  height = 1000;
  top = 0;
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => top);
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation((value) => { top = Math.max(0, Math.min(value, height - 200)); });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe('子代理转录回到底部按钮分层', () => {
  it('卡内内嵌速览（SubagentTranscript）即使离底也绝不渲染回到底部按钮', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscript
          entries={TEST_ENTRIES}
          closed={false}
          taskPrompt="请分析代码风险"
          taskId="task-embed"
        />
      );
    });

    // 初始 taskPrompt 导致 top = 0（离底 800px）
    expect(top).toBe(0);
    // 卡内不应出现回到底部悬浮 FAB
    const button = host.querySelector('button[aria-label="回到底部"]');
    expect(button).toBeNull();
  });

  it('大抽屉沉浸视图（SubagentTranscriptSheet）离底时正常渲染回到底部按钮', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptSheet
          open={true}
          title="审计子代理"
          onClose={() => {}}
          entries={TEST_ENTRIES}
          closed={false}
          taskPrompt="请分析代码风险"
          taskId="task-sheet"
        />
      );
    });

    // 初始 taskPrompt 导致 top = 0（离底 800px）
    expect(top).toBe(0);
    // 抽屉是 portal 到 document.body，因此在 document.body 中查找
    const button = document.body.querySelector('button[aria-label="回到底部"]');
    expect(button).not.toBeNull();
  });
});
