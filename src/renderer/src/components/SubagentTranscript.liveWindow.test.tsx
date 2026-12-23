// @vitest-environment jsdom
/**
 * 桌面子代理转录「运行中尾组 = 活动窗」回归（交互与主对话/移动端同构）：
 *  · 运行中的工具组不再只是摘要行，而是 Exploring/Running + 3 行高滚动视窗；
 *  · 视窗保留完整历史，展开思考不丢弃更早的行。
 *
 * 能红：删掉 TranscriptPane 的 `liveToolsKey` 传递（或 TranscriptItem 的 live 分支）
 * → 页面只剩摘要行、无 `Exploring`；把 ActivityPreview 改回只渲染 tail 3 行
 * → `f0.ts` 消失。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscriptBody } from './SubagentTranscript';
import type { SubagentTranscriptEntry } from '@shared/types';

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
});

function pair(seq: number, title: string): SubagentTranscriptEntry[] {
  return [
    { seq, kind: 'tool_call', text: title, input: '{}', toolCallId: `c${seq}`, toolKind: 'read', toolName: 'read', ts: seq },
    { seq: seq + 1, kind: 'tool_result', output: 'ok', toolCallId: `c${seq}`, ok: true, ts: seq + 1 },
  ];
}

async function render(entries: SubagentTranscriptEntry[]): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SubagentTranscriptBody entries={entries} closed={false} />);
  });
  return host;
}

function clickText(host: HTMLElement, text: string): void {
  const btn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
  if (!btn) throw new Error(`找不到按钮：${text}`);
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('桌面子代理转录运行中活动窗', () => {
  it('真正在途的 bash 工具显示 Running + 扫光 + 走表', async () => {
    const entries: SubagentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'c-run',
        toolKind: 'execute',
        toolName: 'bash',
        text: 'npm test',
        streaming: true,
        ts: 100,
      },
    ];
    const host = await render(entries);
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('running');
    expect(host.textContent).toContain('Running');
    expect(host.querySelector('.tool-scan')).toBeTruthy();
    expect(host.textContent).toContain('1 step ·');
  });

  it('工具全完的运行中尾组显示 Working 停表保留时间且静线 + 3 行高视窗；展开思考后完整历史仍可滚动回看', async () => {
    const entries = [
      ...Array.from({ length: 6 }, (_, i) => pair(i * 2, `f${i}.ts`)).flat(),
      { seq: 100, kind: 'think', text: '**排查思路**\n正文细节', ts: 100 } as SubagentTranscriptEntry,
    ];
    const host = await render(entries);

    // 运行中尾组（工具全部完成等待下一步模型决策）= Working 活动窗（不是摘要行）。
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(host.textContent).toContain('Working');
    expect(host.textContent).not.toContain('Working…');
    expect(host.textContent).toContain('6 steps ·');
    expect(host.querySelector('.tool-scan')).toBeNull();
    expect(host.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(host.textContent).not.toContain('Exploring');
    expect(host.textContent).not.toContain('Read 6 files');
    // 视窗仍高 3 行，但完整历史已挂载，可由内部滚动回看（issue #49）。
    const scroller = host.querySelector<HTMLElement>('[data-activity-scroll]');
    expect(scroller?.style.height).toBe('60px');
    expect(scroller?.className).toContain('overflow-y-auto');
    expect(scroller?.className).not.toContain('overscroll-contain');
    expect(host.textContent).toContain('f5.ts');
    expect(host.textContent).toContain('f0.ts');
    expect(host.textContent).toContain('f2.ts');

    // 展开思考：正文与折叠入口落地，完整工具历史仍留在滚动视窗内。
    clickText(host, 'Thought');
    expect(host.textContent).toContain('正文细节');
    expect(host.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(scroller?.style.height).toBe('60px');
    expect(host.textContent).toContain('f5.ts');
    expect(host.textContent).toContain('f0.ts');
    expect(host.textContent).toContain('f2.ts');
  });
});
