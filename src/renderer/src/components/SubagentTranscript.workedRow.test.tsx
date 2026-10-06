/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理过程流 `Worked for` 折叠行（用户 2026-09-28 截图裁决，两处）：
 *
 *  ① **缺分隔线**：主对话的 `WorkedFor`（MessageList.tsx）在折叠行下方有一条通宽
 *     `mt-2 border-t border-line`，转录里的 `WorkedRow` 没有 —— 同一视觉语言两处不一致，
 *     过程折叠区与回合结论正文之间没有分区边界（用户：「worked for xx秒下面没有分隔线，
 *     正文里是有的」）。
 *  ② **左缘不对齐**：过程流正文挂 `pl-[22px]`（契约 305，与工具行 14px 图标插槽 +
 *     8px gap 的文本列贯通），而 `Worked for` 是裸行从 0 起排 —— 两者左缘相差整 22px
 *     （截图实测：时钟图标墨迹 x=274、正文首字 x=296）。用户裁决取「整行右移 22px」
 *     而非去掉正文缩进（正文那 22px 是与工具行对齐的呼吸带，动它会带偏整片过程流）。
 *
 * 「能红」自检：把 `WorkedRow` 的 `pl-[22px]` 摘掉、或删掉那条 `border-t`，对应用例必须失败。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscriptBody } from './SubagentTranscript';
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

describe('转录 Worked for 折叠行：分隔线与左缘对齐（2026-09-28 裁决）', () => {
  it('折叠行下方有通宽分隔线（旧实现没有 → 红；主对话 WorkedFor 同款）', async () => {
    const host = await renderBody(processEntries(4), true);
    const btn = workedButton(host);
    const row = btn.parentElement!;
    // 分隔线是折叠行的**兄弟**（不随展开收起），且必须通宽（不带 pl-22px）。
    const sep = [...row.children].find((el) => el !== btn && /(^|\s)border-t(\s|$)/.test(el.className));
    expect(sep, 'Worked for 下方缺分隔线').toBeTruthy();
    expect(sep!.className, '分隔线应通宽（不跟行缩进）').not.toContain('pl-[22px]');
    // 与主对话同款配方。
    expect(sep!.className).toContain('mt-2');
    expect(sep!.className).toContain('border-line');
  });

  it('折叠行整行右移 22px，与过程流正文列贯通（旧实现裸行从 0 起排 → 红）', async () => {
    const host = await renderBody(processEntries(4), true);
    expect(workedButton(host).className, 'Worked 行须与正文同列（契约 305 的 22px）').toContain('pl-[22px]');
  });

  it('缩进只挂折叠行按钮：展开区内的过程行不被带偏（否则与顶层过程行错开一整格）', async () => {
    const host = await renderBody(processEntries(4), true);
    const btn = workedButton(host);
    // 外层容器不带缩进 —— 展开区里的工具行/思考行各自从 0 起排，与顶层过程流同列。
    expect(btn.parentElement!.className).not.toContain('pl-[22px]');
  });

  it('正文与折叠行同列：两者都持有 22px 缩进口径（契约 305 修订后的一致性）', async () => {
    // 既有转录：过程块（会折成 Worked for）+ 一段 trailing 正文（保持可见、挂 pl-[22px]）。
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'think', text: 'THINK_A', ts: 1 },
      { seq: 2, kind: 'tool_call', text: 'Edit a.ts', toolCallId: 'c1', toolKind: 'edit', output: 'ok', ts: 2 },
      { seq: 3, kind: 'text', text: 'BODY_MARKER', ts: 3 },
    ];
    const host = await renderBody(entries, true);
    const body = [...host.querySelectorAll<HTMLElement>('.md-body')].find((el) => el.textContent?.includes('BODY_MARKER'));
    expect(body, '找不到 trailing 正文').toBeTruthy();
    expect(body!.className).toContain('pl-[22px]');
    expect(workedButton(host).className).toContain('pl-[22px]');
  });

  it('进行中（未折叠）不出 Worked for 行 —— 分隔线口径不误伤实时过程流', async () => {
    const host = await renderBody(processEntries(4), false);
    expect(host.textContent).not.toContain('Worked');
  });
});
