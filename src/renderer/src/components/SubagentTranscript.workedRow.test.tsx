/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理过程流 `Worked for` 折叠行（用户 2026-10-07 截图裁决，取代 2026-09-28 口径）：
 *
 *  ① **缺分隔线**：主对话的 `WorkedFor`（MessageList.tsx）在折叠行下方有一条通宽
 *     `mt-2 border-t border-line`，转录里的 `WorkedRow` 没有 —— 同一视觉语言两处不一致，
 *     过程折叠区与回合结论正文之间没有分区边界。
 *  ② **左缘三线同轴**：正文（`MarkdownBody`）、`Worked for` 折叠行、折叠行下方的通宽分隔线
 *     三者左缘必须一致。旧实现正文挂 `pl-[22px]`、`WorkedRow` 也右移 22px，而分隔线取通宽
 *     —— 截图实测三根左缘各不相同，读成「正文与 Worked 悬在半空、只有分隔线贴边」。
 *     2026-10-07 用户裁决：统一回主对话 `WorkedFor` 的 0 起口径（正文与折叠行均去缩进）。
 *
 * 「能红」自检：把 `MarkdownBody` 或 `WorkedRow` 的缩进加回去、或删掉那条 `border-t`，
 * 对应用例必须失败。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { foldDefaults } from '@shared/transcriptFold';
import { SubagentTranscriptBody } from './SubagentTranscript';
import { StreamFoldContext } from './stream/StreamFoldContext';
import { Collapsible } from './stream/leaves/Collapsible';
import { EditCard } from './stream/leaves/EditCard';
import { ShellCard } from './stream/leaves/ShellCard';
import { SnapshotRun } from './stream/leaves/SnapshotRun';
import { ThinkingBlock } from './stream/leaves/ThinkingBlock';
import { ToolLine } from './stream/leaves/ToolLine';
import { UserBubble } from './stream/leaves/UserBubble';
import { TranscriptPane } from './stream/TranscriptPane';
import type { TranscriptLeaves } from './stream/TranscriptItem';
import type { SubagentTranscriptEntry } from '@shared/types';

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
});

/** 全是过程块（思考 / 独立工具）—— `closed` 时整段折成一条 `Worked for`。 */
function processEntries(n: number): SubagentTranscriptEntry[] {
  const out: SubagentTranscriptEntry[] = [];
  for (let i = 0; i < n; i++) {
    out.push(
      i % 2 === 0
        ? { seq: i + 1, kind: 'think', text: `THINK_${i}`, ts: i + 1 }
        : { seq: i + 1, kind: 'tool_call', text: `Edit f${i}.ts`, toolCallId: `c${i}`, toolKind: 'edit', output: 'ok', ts: i + 1 },
    );
  }
  return out;
}

async function renderBody(entries: SubagentTranscriptEntry[], closed: boolean): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SubagentTranscriptBody entries={entries} closed={closed} sessionId="sess-1" />);
  });
  return host;
}

/** `Worked for` 折叠行按钮（转录里唯一含该文案的 button）。 */
function workedButton(host: HTMLElement): HTMLButtonElement {
  const btn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Worked'));
  if (!btn) throw new Error('找不到 Worked for 折叠行');
  return btn as HTMLButtonElement;
}

/** 左缘缩进口径：任何 `pl-*` 类都必须缺席（0 起排）。 */
const LEFT_PAD_RE = /(^|\s)pl-/;

describe('转录 Worked for 折叠行：分隔线与左缘三线同轴（2026-10-07 裁决）', () => {
  it('折叠行下方有通宽分隔线（旧实现没有 → 红；主对话 WorkedFor 同款）', async () => {
    const host = await renderBody(processEntries(4), true);
    const btn = workedButton(host);
    const row = btn.parentElement!;
    // 分隔线是折叠行的**兄弟**（不随展开收起），且必须通宽（不带缩进）。
    const sep = [...row.children].find((el) => el !== btn && /(^|\s)border-t(\s|$)/.test(el.className));
    expect(sep, 'Worked for 下方缺分隔线').toBeTruthy();
    expect(LEFT_PAD_RE.test(sep!.className), '分隔线应通宽（不跟行缩进）').toBe(false);
    // 与主对话同款配方。
    expect(sep!.className).toContain('mt-2');
    expect(sep!.className).toContain('border-line');
  });

  it('折叠行从容器左缘 0 起排（旧实现右移 22px → 红）', async () => {
    const host = await renderBody(processEntries(4), true);
    expect(LEFT_PAD_RE.test(workedButton(host).className), 'Worked 行须与分隔线同轴（0 起排）').toBe(false);
  });

  it('缩进只挂内部图标槽：展开区内的过程行不被带偏（否则与顶层过程行错开一整格）', async () => {
    const host = await renderBody(processEntries(4), true);
    const btn = workedButton(host);
    // 外层容器不带缩进 —— 展开区里的工具行/思考行各自从 0 起排，与顶层过程流同列。
    expect(LEFT_PAD_RE.test(btn.parentElement!.className), '折叠行外层容器不得带缩进').toBe(false);
  });

  it('正文与折叠行、分隔线三者同轴（契约 305 修订后的一致性）', async () => {
    // 既有转录：过程块（会折成 Worked for）+ 一段 trailing 正文（保持可见）。
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'think', text: 'THINK_A', ts: 1 },
      { seq: 2, kind: 'tool_call', text: 'Edit a.ts', toolCallId: 'c1', toolKind: 'edit', output: 'ok', ts: 2 },
      { seq: 3, kind: 'text', text: 'BODY_MARKER', ts: 3 },
    ];
    const host = await renderBody(entries, true);
    const body = [...host.querySelectorAll<HTMLElement>('.md-body')].find((el) => el.textContent?.includes('BODY_MARKER'));
    expect(body, '找不到 trailing 正文').toBeTruthy();
    expect(LEFT_PAD_RE.test(body!.className), '正文须与分隔线同轴（不得挂 pl-[22px]）').toBe(false);
    expect(LEFT_PAD_RE.test(workedButton(host).className), '折叠行须与正文同轴').toBe(false);
  });

  it('进行中（未折叠）不出 Worked for 行 —— 分隔线口径不误伤实时过程流', async () => {
    const host = await renderBody(processEntries(4), false);
    expect(() => workedButton(host)).toThrow();
  });

  it('TranscriptPane 与 TranscriptItem 消费 StreamFoldContext 的 workedOpen / toolSummaryOpen 且允许用户覆盖', async () => {
    const leaves: TranscriptLeaves = {
      Collapsible,
      EditCard,
      ShellCard,
      SnapshotRun,
      ThinkingBlock,
      ToolLine,
      UserBubble,
    };
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'tool_call', text: 'Read', input: '{}', toolCallId: 'r1', toolKind: 'read', ts: 1 },
      { seq: 2, kind: 'tool_result', output: 'file body', toolCallId: 'r1', ok: true, ts: 2 },
      { seq: 3, kind: 'text', text: 'FINAL_BODY', ts: 3 },
    ];
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <StreamFoldContext.Provider value={foldDefaults('verbose', 'desktop')}>
          <TranscriptPane entries={entries} closed sessionId="sess-1" leaves={leaves} />
        </StreamFoldContext.Provider>,
      );
    });
    const worked = workedButton(host);
    expect(worked.getAttribute('aria-expanded')).toBe('true');
    const summary = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Read 1 file'));
    expect(summary, 'verbose Provider 下工具组摘要应已展开可见').toBeTruthy();
    // 严格限定到 ActivityGroupSummary 自己的容器，防止误命中外层 WorkedRow 的 Collapsible。
    const summaryCollapsible = [...summary!.parentElement!.querySelectorAll<HTMLElement>('div')].find(
      (el) => el.style.gridTemplateRows === '1fr' || el.style.gridTemplateRows === '0fr',
    );
    expect(summaryCollapsible, '找不到工具组自身的 Collapsible').toBeTruthy();
    expect(summaryCollapsible!.style.gridTemplateRows).toBe('1fr');
    // 用户点击收起工具组摘要应覆写默认值。
    await act(async () => {
      summary!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(summaryCollapsible!.style.gridTemplateRows).toBe('0fr');
    // 用户显式点击收起 Worked for 后应覆写默认值。
    await act(async () => {
      worked.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(worked.getAttribute('aria-expanded')).toBe('false');
  });

  it('SubagentTranscriptBody 在外层 verbose Provider 下仍保持标准档折叠（契约 670/746）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <StreamFoldContext.Provider value={foldDefaults('verbose', 'desktop')}>
          <SubagentTranscriptBody entries={processEntries(4)} closed sessionId="sess-1" />
        </StreamFoldContext.Provider>,
      );
    });
    expect(workedButton(host).getAttribute('aria-expanded')).toBe('false');
  });
});
