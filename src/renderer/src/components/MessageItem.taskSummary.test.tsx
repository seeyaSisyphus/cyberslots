/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理卡「结果摘要」段契约（与手机端同口径）：
 *  ① 标签为「结果摘要」（旧值「结果」）；
 *  ② 正文走 markdown 渲染（不再是带 `**` 标记的等宽纯文本）；
 *  ③ 与过程流做视觉分层：左缘强调条。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { SubagentTranscriptModal } from './SubagentTranscript';
import type { UnifiedMessage } from '../../../shared/types';

/** 终态子代理卡：既有转录（过程流）又有收卡摘要。 */
function taskMsg(summary: string): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-sum-1',
    turnId: 1,
    toolCallId: 'tc-sum',
    title: '审计代码',
    toolName: 'task',
    toolKind: 'task',
    status: 'completed',
    createdAt: 1,
    content: {
      text: summary,
      progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }] },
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

describe('桌面端子代理卡结果摘要段', () => {
  it('标签为「结果摘要」，正文按 markdown 渲染', async () => {
    const el = await render(taskMsg('**加粗结论**\n\n- 逐条核查通过'));
    await expand(el);
    expect(el.textContent).toContain('结果摘要'); // 默认语言 zh；旧值为「结果」
    expect(el.querySelector('strong')?.textContent).toBe('加粗结论');
    expect(el.textContent).not.toContain('**加粗结论**');
    expect(el.querySelector('li')?.textContent).toBe('逐条核查通过');
  });

  it('左缘强调条：摘要段与过程流视觉分层', async () => {
    const el = await render(taskMsg('结论'));
    await expand(el);
    const box = [...el.querySelectorAll('div')].find((d) => d.textContent === '结论');
    expect(box?.className).toContain('border-l-2');
  });

  it('卡内文本 == 派发任务书（KAP）：只呈现一次，末尾不出「结果摘要」段', async () => {
    const msg = taskMsg('PROMPT_MARKER');
    (msg as unknown as { content: Record<string, unknown> }).content.taskPrompt = 'PROMPT_MARKER';
    const el = await render(msg);
    await expand(el);
    expect((el.textContent?.match(/PROMPT_MARKER/g) ?? []).length).toBe(1); // 不重复
    expect(el.textContent).not.toContain('结果摘要');
  });

  it('无任务书的运行中卡：文本即任务书 → 「任务」段排在过程事件之前', async () => {
    const msg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm-brief',
      turnId: 1,
      toolCallId: 'tc-brief',
      title: '子代理',
      toolName: 'task',
      toolKind: 'task',
      status: 'in_progress',
      createdAt: 1,
      content: { text: 'BRIEF_MARKER', progress: { line: '', events: [{ kind: 'tool_call', title: 'EVENT_MARKER' }] } },
    } as unknown as UnifiedMessage;
    const el = await render(msg);
    await expand(el);
    const text = el.textContent ?? '';
    expect(text).toContain('任务');
    expect(text.indexOf('BRIEF_MARKER')).toBeLessThan(text.indexOf('EVENT_MARKER'));
  });

  it('放大模态：任务书段 + 结果摘要段都在（与卡片同款）', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptModal
          open
          title="子代理"
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
          closed
          taskPrompt="BRIEF_MARKER"
          summary="**结论**"
          sessionId="test-session"
          onClose={() => {}}
        />,
      );
    });
    const text = host.textContent ?? '';
    expect(text).toContain('BRIEF_MARKER');
    expect(text).toContain('结果摘要');
    expect(host.querySelector('strong')?.textContent).toBe('结论');
  });

  it('放大模态：两段的行内路径走 FileChip（sessionId 已透传，与卡内同口径）', async () => {
    await act(async () => {
      root.render(
        <SubagentTranscriptModal
          open
          title="子代理"
          entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
          closed
          taskPrompt="看 `src/renderer/src/components/MessageItem.tsx` 这个文件"
          summary="结论见 `mobile/src/components/TurnParts.tsx`"
          sessionId="test-session"
          onClose={() => {}}
        />,
      );
    });
    // 任务书段 + 结果摘要段各一枚文件胶囊（缺 sessionId 时退化为普通 code，拿不到 .file-chip）。
    expect(host.querySelectorAll('.file-chip').length).toBeGreaterThanOrEqual(2);
  });

  it('无转录（旧数据）分支同款：markdown + 强调条，不留两套样式', async () => {
    const msg = taskMsg('**旧卡结论**');
    (msg as unknown as { content: { progress: unknown } }).content.progress = { line: '', events: [{ kind: 'text', title: 'EVENT' }] };
    const el = await render(msg);
    await expand(el);
    expect(el.querySelector('strong')?.textContent).toBe('旧卡结论');
    const box = [...el.querySelectorAll('div')].find((d) => d.textContent === '旧卡结论');
    expect(box?.className).toContain('border-l-2');
  });
});
