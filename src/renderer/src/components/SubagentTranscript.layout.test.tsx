/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理过程流左缘契约（用户 2026-10-07 截图裁决，取代 2026-09-28 口径）：
 *  ① 过程流直接回复正文（`MarkdownBody` / `LongBodyText`）**不得**挂 `pl-[22px]`
 *     一类缩进 —— 正文、`Worked for` 折叠行、折叠行下方的通宽分隔线三者左缘同轴；
 *  ② 缩进层级由各自内部图标槽承担（工具行 `RowIconSlot`、思考行、分段块的
 *     `ml-[6px] border-l-2 pl-3.5`），不体现在正文的外边距上；
 *  ③ 短文本与超长文本展开后均保持同口径（0 起排）。
 *
 * 「能红」自检：把 `MarkdownBody` 的 `pl-[22px]` 加回去，本文件对应用例必须失败。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscriptBody } from './SubagentTranscript';
import type { SubagentTranscriptEntry } from '@shared/types';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

/** 左缘缩进口径：任何 `pl-*` 类都必须缺席（0 起排）。 */
const LEFT_PAD_RE = /(^|\s)pl-/;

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

describe('桌面端子代理过程流正文左缘（2026-10-07 裁决：三线同轴 0 起排）', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('过程流正文（MarkdownBody）不挂 pl-* —— 与分隔线/折叠行同轴', async () => {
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
      expect(LEFT_PAD_RE.test(el.className), '正文不得挂 pl-* 缩进（契约 305 修订后）').toBe(false);
    });
  });

  it('长文本收起行展开后，内层正文同样不挂 pl-*', async () => {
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
    expect(LEFT_PAD_RE.test(textBody!.className), '展开后的正文同样不得挂 pl-*').toBe(false);
  });
});
