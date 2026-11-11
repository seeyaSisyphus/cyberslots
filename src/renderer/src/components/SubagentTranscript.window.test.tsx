/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理过程流「条目层懒渲染」契约（显示层刀口，数据层不动）：
 *
 *  ① 尾部窗口：默认只把最后 TRANSCRIPT_ITEM_WINDOW 条挂进 DOM —— 旧实现全量渲染，
 *     2000 条全进 DOM，必红（本文件用「窗口外条目一个字都不在」证伪，不只看计数）；
 *  ② 逐步展开：「显示更早的 N 条」每点一次多放 N 条，顺序仍是时间升序、最先看到的是
 *     尾部；反复点到底后 2000 条**一条不丢**（证明是懒渲染不是丢数据）；
 *  ③ 已完成卡（整段折成 `Worked for` 一行）展开后同样窗口化 —— 终态卡是长任务卡的
 *     常态入口，只窗口化顶层条目对它无效；单个工具组内（一组 read/search 会全并进
 *     一组）同理；
 *  ④ 超大正文块默认收起、点开才逐字进 DOM —— 旧实现一上来就平铺全文，必红。
 *
 * 计数锚点：TailWindowed 给每个进 DOM 的条目套一层 `data-tx-item`（`contents`
 * 包裹，版式上等于不存在）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentTranscript, SubagentTranscriptBody, TRANSCRIPT_ITEM_WINDOW, TRANSCRIPT_LONG_BODY_CHARS } from './SubagentTranscript';
import { isLongSubagentBody, SUBAGENT_LONG_BODY_CHARS, SUBAGENT_TRANSCRIPT_WINDOW } from '@shared/subagentTranscript';
import type { SubagentTranscriptEntry } from '@shared/types';

const W = TRANSCRIPT_ITEM_WINDOW;

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
});

/**
 * 交替「正文 / 独立工具」条目（n 条 → n 个渲染项）。
 *
 * 为什么必须交替：相邻同类 text 会被 buildTranscriptMessages 合并成一条气泡
 * （逐条建卡会碎成一地），交替才保证「一条目 = 一渲染项」；工具取 toolKind='edit'
 * （不入 explore/shell 组、独立成行），并带 output 落 completed 终态 —— 否则
 * 「进行中的卡不折进 Worked for」，③ 的整段折叠就观测不到。
 */
function manyEntries(n: number): SubagentTranscriptEntry[] {
  const out: SubagentTranscriptEntry[] = [];
  for (let i = 0; i < n; i++) {
    out.push(
      i % 2 === 0
        ? { seq: i + 1, kind: 'text', text: `BODY_${i}`, ts: i + 1 }
        : { seq: i + 1, kind: 'tool_call', text: `Edit f${i}.ts`, toolCallId: `c${i}`, toolKind: 'edit', output: 'ok', ts: i + 1 },
    );
  }
  return out;
}

/** 交替「思考 / 独立工具」条目 —— 全是过程块，终态时整段折成一条 `Worked for`。 */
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

/** 全 read 条目 —— buildStream 会把连续的同类工具并成**一个** explore 组。 */
function readEntries(n: number): SubagentTranscriptEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    kind: 'tool_call' as const,
    text: `Read f${i}.ts`,
    toolCallId: `c${i}`,
    toolKind: 'read',
    output: 'ok',
    ts: i + 1,
  }));
}

async function renderBody(
  entries: SubagentTranscriptEntry[],
  closed = false,
  opts?: { taskPrompt?: string; taskPromptTruncated?: boolean },
): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <SubagentTranscriptBody
        entries={entries}
        closed={closed}
        taskPrompt={opts?.taskPrompt}
        taskPromptTruncated={opts?.taskPromptTruncated}
        sessionId="sess-1"
      />,
    );
  });
  return host;
}

/** 进 DOM 的条目（含各层窗口）。 */
function domItems(host: HTMLElement): Element[] {
  return [...host.querySelectorAll('[data-tx-item]')];
}

function buttonWith(host: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;
}

async function clickText(host: HTMLElement, text: string): Promise<void> {
  const btn = buttonWith(host, text);
  expect(btn, `找不到按钮：${text}`).toBeTruthy();
  await act(async () => {
    btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** Collapsible 收起是「先播完动效再卸载子内容」（MOTION_PANE + 40ms 兜底）——
 *  断「收起来了」必须等这一拍落地，否则看到的还是收起前一帧。 */
async function settleCollapse(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
}

/** 用同一 root 连续渲染多帧（流式追加）。 */
async function renderIncremental(host: HTMLElement, root: ReturnType<typeof createRoot>, entries: SubagentTranscriptEntry[]): Promise<void> {
  await act(async () => {
    root.render(<SubagentTranscriptBody entries={entries} closed={false} />);
  });
}

/** 子代理卡（含任务书 / 结果摘要两段）—— 与 MessageItem 里渲染的是同一个 SubagentSection。 */
async function renderCard(props: { taskPrompt?: string; summary?: string }): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <SubagentTranscript
        entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
        closed={false}
        taskPrompt={props.taskPrompt}
        summary={props.summary}
        sessionId="sess-1"
      />,
    );
  });
  return host;
}

describe('桌面端子代理过程流条目层懒渲染（尾部窗口）', () => {
  it('2000 条：首次只挂最后 120 条，窗口外的条目一个字都不在 DOM（旧实现挂 2000 条 → 红）', async () => {
    const host = await renderBody(manyEntries(2000));
    const rendered = domItems(host);
    expect(rendered.length).toBe(W);
    // 内容维度证伪旧实现：窗口外（更早）的条目根本没进 DOM。
    expect(host.textContent).toContain('BODY_1880'); // 窗口起点 = 2000 - 120
    expect(host.textContent).not.toContain('f1879.ts'); // 窗口外的前一条
    expect(host.textContent).not.toContain('BODY_0');
    // 最先渲染的是尾部、且窗口内仍是时间升序（正文段在前、其后紧跟它的工具段）。
    expect(rendered[0]!.textContent).toContain('BODY_1880');
    expect(rendered[1]!.textContent).toContain('f1881.ts');
    expect(rendered.at(-1)!.textContent).toContain('f1999.ts');
  });

  it('点「显示更早的 120 条」每次多放 120 条，补在窗口前（顺序不乱）', async () => {
    const host = await renderBody(manyEntries(2000));
    await clickText(host, `显示更早的 ${W} 条`);
    const rendered = domItems(host);
    expect(rendered.length).toBe(W * 2);
    expect(rendered[0]!.textContent).toContain('BODY_1760'); // 新的窗口起点
    expect(rendered[W]!.textContent).toContain('BODY_1880'); // 上一轮的起点仍在、位置后移
    expect(rendered.at(-1)!.textContent).toContain('f1999.ts');
    expect(host.textContent).not.toContain('BODY_1759'); // 仍未越界到窗口外
  });

  it('反复点到底：2000 条全部可达、一条不漏（不是丢数据）', async () => {
    const host = await renderBody(manyEntries(2000));
    for (let guard = 0; guard < 40; guard++) {
      const btn = buttonWith(host, '显示更早的');
      if (!btn) break;
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    const rendered = domItems(host);
    expect(rendered.length).toBe(2000);
    expect(buttonWith(host, '显示更早的')).toBeUndefined(); // 到底后按钮消失
    const missing: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const mark = i % 2 === 0 ? `BODY_${i}` : `f${i}.ts`;
      if (!(rendered[i]!.textContent ?? '').includes(mark)) missing.push(i);
    }
    expect(missing).toEqual([]);
  });

  it('已完成卡：整段折成一条 Worked for，展开后内层同样只挂 120 条', async () => {
    const host = await renderBody(processEntries(2000), true);
    expect(domItems(host).length).toBe(1); // 顶层只有折叠行
    expect(host.textContent).toContain('Worked');
    await clickText(host, 'Worked');
    const rendered = domItems(host);
    expect(rendered.length).toBe(1 + W); // 折叠行自身 + 内层窗口
    expect(rendered[1]!.textContent).toContain('Thought'); // 内层起点 = 1880（思考块收起只留行标）
    expect(rendered.at(-1)!.textContent).toContain('f1999.ts');
    // 内层也能继续往前放（按钮挂在内层）
    await clickText(host, `显示更早的 ${W} 条`);
    expect(domItems(host).length).toBe(1 + W * 2);
  });

  it('单个工具组内 2000 条同样窗口化（一组连续 read 会全并进一组）', async () => {
    // 追加正文尾巴 → 该组成为历史组（运行中的尾组是活动窗，另有用例覆盖）。
    const host = await renderBody([...readEntries(2000), { seq: 99999, kind: 'text', text: 'DONE', ts: 99999 }]);
    expect(domItems(host).length).toBe(2); // 组摘要行 + 正文尾巴
    expect(host.textContent).toContain('Read 2000 files');
    await clickText(host, 'Read 2000 files');
    const rendered = domItems(host);
    expect(rendered.length).toBe(2 + W);
    expect(rendered[1]!.textContent).toContain('f1880.ts');
    expect(rendered[W]!.textContent).toContain('f1999.ts');
    expect(rendered.at(-1)!.textContent).toContain('DONE');
    expect(host.textContent).not.toContain('f1879.ts');
  });

  it('任务书恒定置顶：2000 条条目 + taskPrompt 时气泡仍在，rest 窗口仍为 120', async () => {
    const host = await renderBody(manyEntries(2000), false, { taskPrompt: 'PROMPT_MARKER 派发任务书' });
    // 气泡摘出窗口：不进 `data-tx-item` 计数。
    const bubble = host.querySelector('[data-msg-id="st-prompt"]');
    expect(bubble, '任务书气泡不在 DOM 里').toBeTruthy();
    expect(bubble!.textContent).toContain('PROMPT_MARKER');
    expect(domItems(host).length).toBe(W); // rest 窗口仍为 120（气泡不占名额）
    // 窗口外正文照旧不进 DOM（气泡不改变窗口口径）。
    expect(host.textContent).not.toContain('BODY_0');
    expect(host.textContent).toContain('BODY_1880');
    // 气泡排在全部窗口条目之前。
    const firstItem = domItems(host)[0]!;
    expect(firstItem.textContent).toContain('BODY_1880');
    expect(bubble!.compareDocumentPosition(firstItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('任务书气泡不被 Worked for 折叠吞噬：终态（closed）时仍在、且先于过程折叠行', async () => {
    const host = await renderBody(processEntries(20), true, { taskPrompt: 'PROMPT_MARKER 派发任务书' });
    const bubble = host.querySelector('[data-msg-id="st-prompt"]');
    expect(bubble, '终态时任务书气泡被折叠吞掉').toBeTruthy();
    expect(bubble!.textContent).toContain('PROMPT_MARKER');
    expect(host.textContent).toContain('Worked');
    // DOM 顺序：气泡先于过程折叠行。
    const workedBtn = buttonWith(host, 'Worked');
    expect(workedBtn).toBeTruthy();
    expect(bubble!.compareDocumentPosition(workedBtn!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('readOnly 任务书气泡无回退钮，只保留复制', async () => {
    const host = await renderBody([{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }], false, { taskPrompt: '任务书' });
    const bubble = host.querySelector<HTMLElement>('[data-msg-id="st-prompt"]')!;
    // 操作行常驻占位（group-hover/user）：readOnly 下 canUndo 恒 false → 只挂复制按钮。
    const copyRow = bubble.querySelector('[class*="group-hover/user"]');
    expect(copyRow, '操作行未渲染').toBeTruthy();
    const rowButtons = [...copyRow!.querySelectorAll('button')];
    expect(rowButtons.length).toBe(1); // 只保留复制；回退入口不渲染
    expect(rowButtons[0]!.querySelector('svg')).toBeTruthy();
  });

  it('taskPromptTruncated → 气泡上方渲染截断小字提示', async () => {
    const host = await renderBody([{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }], false, {
      taskPrompt: '任务书',
      taskPromptTruncated: true,
    });
    const bubble = host.querySelector<HTMLElement>('[data-msg-id="st-prompt"]')!;
    const notice = [...bubble.querySelectorAll('div')].find((d) => d.textContent === '派发任务内容已截断' && d.children.length === 0);
    expect(notice, '截断小字提示不在气泡里').toBeTruthy();
    expect(notice!.className).toContain('text-[11px]');
    expect(notice!.className).toContain('text-ink-faint');
    // 小字是包裹层首个子元素：排在用户气泡本体之前（上方）。
    expect(bubble.firstElementChild).toBe(notice);
    expect(bubble.children.length).toBe(2);
    // 气泡本体在提示之后。
    expect(notice!.compareDocumentPosition(bubble.children[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('只有任务书（entries 为空）时也成件：气泡照常渲染，不触发空守卫早退', async () => {
    const host = await renderBody([], false, { taskPrompt: 'ONLY_PROMPT' });
    const bubble = host.querySelector('[data-msg-id="st-prompt"]');
    expect(bubble, '空条目 + 任务书时气泡丢失（空守卫把 prompt 算漏了）').toBeTruthy();
    expect(bubble!.textContent).toContain('ONLY_PROMPT');
    expect(domItems(host).length).toBe(0); // rest 为空：窗口无条目
    // 卡内承载同样放行（SubagentTranscript 的 `!entries.length && !taskPrompt` 守卫不吞）。
    const cardHost = document.createElement('div');
    document.body.appendChild(cardHost);
    const cardRoot = createRoot(cardHost);
    roots.push(cardRoot);
    await act(async () => {
      cardRoot.render(<SubagentTranscript entries={[]} closed={false} taskPrompt="ONLY_PROMPT" sessionId="sess-1" />);
    });
    expect(cardHost.querySelector('[data-msg-id="st-prompt"]')).toBeTruthy();
  });
});

describe('桌面端子代理过程流超大正文块', () => {
  it('超阈值正文默认收起、点开才逐字进 DOM（旧实现一上来就平铺全文 → 红）', async () => {
    const text = `LONG_HEAD_${'x'.repeat(TRANSCRIPT_LONG_BODY_CHARS + 20)}_LONG_TAIL`;
    const host = await renderBody([{ seq: 1, kind: 'text', text, ts: 1 }]);
    expect(domItems(host).length).toBe(1);
    expect(host.textContent).not.toContain('LONG_HEAD_'); // 收起：正文一个字都没进 DOM
    expect(host.textContent).toContain(String(text.length)); // 按钮上给出体量

    await clickText(host, '展开长正文');
    const shown = host.textContent ?? '';
    expect(shown).toContain('LONG_HEAD_');
    expect(shown).toContain('_LONG_TAIL');
    expect(shown).toContain('x'.repeat(TRANSCRIPT_LONG_BODY_CHARS + 20)); // 全文逐字可见（无省略）
    expect(buttonWith(host, '折叠长正文')).toBeTruthy(); // 可再次收起

    await clickText(host, '折叠长正文');
    await settleCollapse();
    expect(host.textContent).not.toContain('LONG_HEAD_');
  });

  it('阈值以内的正文照旧直接渲染（不引入无谓的一次点击）', async () => {
    const text = 'x'.repeat(TRANSCRIPT_LONG_BODY_CHARS);
    const host = await renderBody([{ seq: 1, kind: 'text', text, ts: 1 }]);
    expect(host.textContent).toContain('x'.repeat(TRANSCRIPT_LONG_BODY_CHARS));
    expect(buttonWith(host, '展开长正文')).toBeUndefined();
  });

  it('流式增长跨过阈值时不从眼前收起：已平铺的实例保持展开（旧实现跨过即折叠 → 红）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await renderIncremental(host, root, [{ seq: 1, kind: 'text', text: 'SHORT_START', ts: 1 }]);
    expect(host.textContent).toContain('SHORT_START'); // 首帧是短正文：直接平铺

    // 同一条正文随 delta 长大、跨过阈值（阈值以内 → 超阈值）
    await renderIncremental(host, root, [{ seq: 1, kind: 'text', text: `SHORT_START${'x'.repeat(SUBAGENT_LONG_BODY_CHARS + 10)}`, ts: 1 }]);
    expect(host.textContent).toContain('SHORT_START'); // 仍在屏上，没被折叠掉
    expect(buttonWith(host, '展开长正文')).toBeUndefined(); // 也没有出现「突然收起」的按钮

    // 但用户主动点「折叠」必须真的收起（不能因为钉住逻辑点了没反应）
    await clickText(host, '折叠长正文');
    await settleCollapse();
    expect(host.textContent).not.toContain('SHORT_START');
  });
});

describe('桌面端：追加新条目不右移窗口', () => {
  it('子代理仍在跑（尾部不断追加）时，已放出的历史原地不动', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await renderIncremental(host, root, manyEntries(400)); // 窗口起点 = 280
    await clickText(host, `显示更早的 ${W} 条`); // 起点 → 160
    expect(domItems(host).length).toBe(W * 2);
    expect(host.textContent).toContain('BODY_160'); // 刚放出来的最早一条

    // 流式追加 60 条：起点若按「已多放的条数」记会整体右移 60 → BODY_160 又被挤出不可见。
    await renderIncremental(host, root, manyEntries(460));
    expect(host.textContent).toContain('BODY_160'); // 原地不动
    expect(host.textContent).not.toContain('BODY_159');
    expect(domItems(host).length).toBe(W * 2 + 60);
    expect(domItems(host).at(-1)!.textContent).toContain('f459.ts'); // 新条目照样进 DOM
  });
});

describe('桌面端子代理卡：任务书气泡 / 结果摘要的超大正文', () => {
  const BRIEF = `BRIEF_HEAD_${'x'.repeat(SUBAGENT_LONG_BODY_CHARS + 50)}_BRIEF_TAIL`;
  const RESULT = `RESULT_HEAD_${'y'.repeat(SUBAGENT_LONG_BODY_CHARS + 50)}_RESULT_TAIL`;

  it('任务书超阈值 → 用户气泡：纯文本 + CSS 限高，全文在 DOM，无「展开长正文」钮', async () => {
    const host = await renderCard({ taskPrompt: BRIEF });
    const bubble = host.querySelector('[data-msg-id="st-prompt"]');
    expect(bubble, '任务书气泡不在 DOM 里').toBeTruthy();
    // 纯文本气泡：全文在 DOM（限高是 CSS 视觉裁剪，不是折叠卸载）。
    expect(bubble!.textContent).toContain('BRIEF_HEAD_');
    expect(bubble!.textContent).toContain('_BRIEF_TAIL');
    expect(bubble!.textContent).toContain('x'.repeat(SUBAGENT_LONG_BODY_CHARS + 50));
    // 不再走 SubagentSection 的「展开长正文」折叠钮。
    expect(buttonWith(host, '展开长正文')).toBeUndefined();
    // 任务书本身不是 markdown 段（过程流正文的 `.md-body` 不受影响，只看气泡内部）。
    expect(bubble!.querySelector('.md-body')).toBeNull();
    expect(bubble!.querySelector('.file-chip')).toBeNull();
  });

  it('结果摘要超阈值默认收起、点开才逐字进 DOM（旧实现一上来就平铺全文 → 红）', async () => {
    const host = await renderCard({ summary: RESULT });
    expect(host.textContent).toContain('结果摘要');
    expect(host.textContent).not.toContain('RESULT_HEAD_');
    expect(host.textContent).toContain(String(RESULT.length));

    await clickText(host, '展开长正文');
    const shown = host.textContent ?? '';
    expect(shown).toContain('RESULT_HEAD_');
    expect(shown).toContain('_RESULT_TAIL');
    expect(shown).toContain('y'.repeat(SUBAGENT_LONG_BODY_CHARS + 50));
  });

  it('阈值以内的任务书 / 结果摘要照旧直接渲染（不引入无谓的一次点击）', async () => {
    const brief = 'x'.repeat(SUBAGENT_LONG_BODY_CHARS);
    const host = await renderCard({ taskPrompt: brief, summary: '结论' });
    expect(host.textContent).toContain(brief);
    expect(host.textContent).toContain('结论');
    expect(buttonWith(host, '展开长正文')).toBeUndefined();
  });
});

describe('桌面端：窗口步长 / 长正文阈值与共享件同源', () => {
  it('两个常量就是 @shared/subagentTranscript 的真源（端内不留同值第二份）', () => {
    expect(TRANSCRIPT_ITEM_WINDOW).toBe(SUBAGENT_TRANSCRIPT_WINDOW);
    expect(TRANSCRIPT_LONG_BODY_CHARS).toBe(SUBAGENT_LONG_BODY_CHARS);
    // 判定口径同源：恰好等于阈值不算长（既有断言依赖这一点）。
    expect(isLongSubagentBody('x'.repeat(SUBAGENT_LONG_BODY_CHARS))).toBe(false);
    expect(isLongSubagentBody('x'.repeat(SUBAGENT_LONG_BODY_CHARS + 1))).toBe(true);
  });
});

/** 用户 2026-09-26 截图裁决：任务卡内「分隔线多余 / 左缘不对齐」两处。 */
describe('桌面端子代理卡：分隔线与左缘对齐（2026-09-26 裁决）', () => {
  /** 段（SubagentSection）的 markdown 正文容器：左缘强调条 + 限高滚动。 */
  const sectionBody = (host: HTMLElement, nth = 0): HTMLElement => {
    const all = [...host.querySelectorAll<HTMLElement>('.md-body.max-h-60')];
    const el = all[nth];
    if (!el) throw new Error('任务/结果段的正文容器不在 DOM 里');
    return el;
  };

  /** 从正文容器往上数「分隔线」（`border-t`）层数 —— 双分隔线 = 计数多一条。 */
  const separatorsAbove = (el: HTMLElement): HTMLElement[] => {
    const out: HTMLElement[] = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p.className.includes('border-t')) out.push(p);
    }
    return out;
  };

  it('任务书气泡不自带任何边框线：卡容器是它上方唯一的分隔线（旧实现段级双线 → 红）', async () => {
    const host = await renderCard({ taskPrompt: '任务书正文' });
    const bubble = host.querySelector<HTMLElement>('[data-msg-id="st-prompt"]');
    expect(bubble, '任务书气泡不在 DOM 里').toBeTruthy();
    // 气泡自身与包裹层都不得挂横线 —— 过程区入口线由卡容器唯一承担。
    expect(bubble!.className).not.toContain('border-t');
    expect(bubble!.parentElement?.className ?? '').not.toContain('border-t');
    const seps = separatorsAbove(bubble!);
    // 唯一那条来自卡容器自身（与卡头的分隔）。
    expect(seps.length).toBe(1);
    expect(seps[0]!.className).toContain('bg-bg-panel'); // 卡容器，而非段自带
  });

  it('结果摘要段与过程流之间有且只有一条分隔线（它需要线，但不与卡容器重复）', async () => {
    const host = await renderCard({ taskPrompt: '任务书正文', summary: '结论正文' });
    // 任务书不再走 SubagentSection（气泡无 `.md-body`），结果摘要段是唯一的段正文容器。
    const seps = separatorsAbove(sectionBody(host, 0));
    // ① 结果段自己的分隔线（流末，与过程流分开）② 卡容器与卡头的分隔。
    expect(seps.length).toBe(2);
    expect(seps[0]!.className).not.toContain('bg-bg-panel'); // 段级 wrapper：只给线与上距
    expect(seps[0]!.className).toContain('pt-2');
  });

  it('左缘强调条与行图标同轴：`ml-[6px]` + `pl-3.5`（旧实现裸 border-l-2 + pl-2.5 → 红）', async () => {
    const host = await renderCard({ summary: '结论正文' });
    const cls = sectionBody(host, 0).className;
    // 2px 边框中心落在段左缘 +7px = 上方 14px 行图标插槽中心（主对话/手机端同款口径）。
    expect(cls).toContain('ml-[6px]');
    expect(cls).toContain('border-l-2');
    expect(cls).toContain('pl-3.5');
    expect(cls).not.toContain('pl-2.5');
  });

  it('段内容与同卡过程流同列：段级 wrapper 不再自带横向 padding（旧实现多缩进 12px → 红）', async () => {
    const host = await renderCard({ taskPrompt: '任务书正文', summary: '结论正文' });
    const seps = separatorsAbove(sectionBody(host, 0));
    expect(seps[0]!.className).not.toContain('px-3');
  });

  it('展开工具组的手风琴左缘同轴（旧实现漏 `ml-[6px]` → 红）', async () => {
    // 历史组（正文尾巴在后）才走摘要行；运行中的尾组是活动窗。
    const host = await renderBody([...readEntries(3), { seq: 9999, kind: 'text', text: 'DONE', ts: 9999 }]);
    await clickText(host, 'Read 3 files');
    const rail = host.querySelector<HTMLElement>('div.border-l-2.border-line');
    expect(rail).toBeTruthy();
    expect(rail!.className).toContain('ml-[6px]');
    expect(rail!.className).toContain('pl-3.5');
  });
});
