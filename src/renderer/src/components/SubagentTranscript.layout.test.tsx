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
 *
 * **断言面只覆盖过程流正文**（P2-2）：结果摘要段（`SubagentTranscript` 的 `after`
 * 槽，`SubagentSection`）同样是 `.md-body`，但它的 `ml-[6px] border-l-2 pl-3.5`
 * 是**刻意**的左缘强调条口径（与行图标同轴），不属于「过程流正文 0 起排」契约。
 * 旧用例用全量 `.md-body` 选择器，只因为 fixture 没传 `summary` 才侥幸通过 ——
 * 卡上一旦有结果摘要就会误伤。故过程流正文一律取尾部窗口内的
 * `[data-tx-item] .md-body`（`after` 槽在窗口之外），并补一条带 `summary` 的
 * 回归用例：摘要段的 `pl-3.5` 合法存在，过程流断言仍必须绿。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscript, SubagentTranscriptBody } from './SubagentTranscript';
import type { SubagentTranscriptEntry } from '@shared/types';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

/** 左缘缩进口径：任何 `pl-*` 类都必须缺席（0 起排）。 */
const LEFT_PAD_RE = /(^|\s)pl-/;

/** 过程流正文容器：只取尾部窗口内的 `.md-body`（`data-tx-item` 由 `TailWindowed`
 *  挂载）。结果摘要段在 `after` 槽、位于窗口之外 —— 它自带的 `pl-3.5` 是段级
 *  强调条的刻意口径，不在「过程流正文 0 起排」的断言面内（见文件头 P2-2）。 */
const processBodies = (host: HTMLElement): Element[] => [...host.querySelectorAll('[data-tx-item] .md-body')];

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

/** 卡内承载（`SubagentTranscript`）：带结果摘要段的回归用例走这里 —— 摘要段由
 *  `after` 槽渲染，和生产卡（`SubagentSection`）同一条路径。 */
async function renderCard(entries: SubagentTranscriptEntry[], summary: string): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SubagentTranscript entries={entries} closed={false} summary={summary} sessionId="layout" />);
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
    const textBodies = processBodies(host);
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
    expect(processBodies(host).length).toBe(0);
    const toggleBtn = host.querySelector('button');
    expect(toggleBtn).toBeTruthy();

    // 点击展开
    await act(async () => {
      toggleBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const textBody = host.querySelector('[data-tx-item] .md-body');
    expect(textBody).toBeTruthy();
    expect(LEFT_PAD_RE.test(textBody!.className), '展开后的正文同样不得挂 pl-*').toBe(false);
  });

  it('带结果摘要段的卡：摘要段合法的 pl-3.5 不得被过程流左缘断言误伤', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'text', text: 'process body without padding.', ts: 1 },
    ];
    const summary = 'SUMMARY_BODY_MARKER';
    const host = await renderCard(entries, summary);

    // 反例证明：全量 `.md-body` 选择器会把摘要段（`pl-3.5`）当过程流正文误判 ——
    // 旧 fixture 不传 summary 才侥幸绿；这里把摘要段真实渲染出来。
    const allBodies = [...host.querySelectorAll('.md-body')];
    expect(allBodies.length).toBe(2);
    const summaryBody = allBodies.find((el) => el.textContent?.includes(summary));
    expect(summaryBody, '结果摘要段正文缺失（fixture 未生效）').toBeTruthy();
    expect(LEFT_PAD_RE.test(summaryBody!.className), '摘要段的 pl-3.5 是刻意口径，不在本契约断言面').toBe(true);

    // 过程流正文（窗口内）仍然 0 起排，且断言面确实只有它。
    const bodies = processBodies(host);
    expect(bodies.length).toBe(1);
    expect(LEFT_PAD_RE.test(bodies[0]!.className), '过程流正文不得挂 pl-* 缩进（契约 305 修订后）').toBe(false);
  });
});
