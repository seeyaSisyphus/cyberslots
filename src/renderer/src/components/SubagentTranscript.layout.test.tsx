/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理过程流正文左侧对齐契约：
 *  ① 过程流正文（MarkdownBody）必须显式挂载 `pl-[22px]` 内边距，
 *     确保正文左边缘与工具行（RowIconSlot 14px + gap-2 8px = 22px）、
 *     思考行及分段块（SubagentSection 22px）文本起始列绝对贯通对齐；
 *  ② 左侧与卡片左内边距（px-3 12px）共同构成 34px 呼吸缓冲带，
 *     根除正文直接贴死在卡片左边缘（12px）的拥挤感与参差锯齿；
 *  ③ 短文本与超长文本展开后均保持同口径 22px 边距。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscriptBody } from './SubagentTranscript';
import type { SubagentTranscriptEntry } from '@shared/types';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

async function renderBody(entries: SubagentTranscriptEntry[], closed = false): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SubagentTranscriptBody entries={entries} closed={closed} />);
  });
  return host;
}

describe('桌面端子代理过程流正文左侧对齐', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('过程流正文（MarkdownBody）挂载 pl-[22px]，与工具调用文本起始列对齐', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'text', text: 'extraction rule ( qoder. removal) to reconstruct each damaged site.', ts: 1 },
      { seq: 2, kind: 'tool_call', text: 'Bash', input: '{}', toolCallId: 'c1', toolKind: 'execute', ts: 2 },
      { seq: 3, kind: 'tool_result', output: 'ok', toolCallId: 'c1', ok: true, ts: 3 },
      { seq: 4, kind: 'text', text: 'I am splitting the file into independent line-range audits.', ts: 4 },
      { seq: 5, kind: 'think', text: 'thinking process', ts: 5 },
    ];
    const host = await renderBody(entries);
    const textBodies = host.querySelectorAll('.md-body');
    expect(textBodies.length).toBe(2);
    textBodies.forEach((el) => {
      // 必须包含 pl-[22px]，使正文与工具行文本列对齐并留出呼吸空间
      expect(el.className).toContain('pl-[22px]');
    });
  });

  it('长文本收起行展开后，内层正文同样持有 pl-[22px]', async () => {
    const big = 'A'.repeat(5000);
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'text', text: big, ts: 1 },
    ];
    const host = await renderBody(entries);
    // 默认折叠态：正文不在 DOM 内，只有展开按钮
    expect(host.querySelectorAll('.md-body').length).toBe(0);
    const toggleBtn = host.querySelector('button');
    expect(toggleBtn).toBeTruthy();

    // 点击展开
    await act(async () => {
      toggleBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const textBody = host.querySelector('.md-body');
    expect(textBody).toBeTruthy();
    expect(textBody!.className).toContain('pl-[22px]');
  });
});
