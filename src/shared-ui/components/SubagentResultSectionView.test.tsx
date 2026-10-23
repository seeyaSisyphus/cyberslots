// @vitest-environment jsdom
/**
 * shared-ui SubagentResultSectionView DOM/行为契约（跨端唯一实现的搬移保真锚点）：
 * - 标签只来自注入的 `label`，折叠行文案只来自注入的 `labels`（共享层禁 useT）；
 * - 正文**只经 `renderMarkdown` 注入**（共享层不直接渲染 markdown、不带正文容器类名：
 *   桌面正文容器必须自带 `.md-body.max-h-60`，移动端正文容器不带 `md-body`）；
 * - `chromeClassName` 缺省 = 只出内容（桌面 bare 档）；给了才套外层 chrome；
 * - `labelClassName` 追加在标签基础类名之后（桌面 10px / 移动 9.5px，刻意不统一）；
 * - `collapsible=true`：超 `SUBAGENT_LONG_BODY_CHARS` 默认收起（正文一个字都不进
 *   DOM），折叠行给出体量数字，点开展开逐字全文、再点收起；
 * - `collapsible=false`：段级不折叠（移动端由注入的正文块内部折叠），正文恒在 DOM；
 * - 钉住态：短起手的实例跨过阈值不被收起；长起手被复用到短正文时保持展开。
 *
 * 能红自检（契约 203）：
 *  - 把 `collapsible` 判断删掉（长正文直接平铺）→ #2 红；
 *  - 把 `labels.expand(text.length)` 写成固定文案 → #2 红（体量数字丢失）；
 *  - 把 `chromeClassName` 缺省时仍套一层 div → #4 红；
 *  - 把 `labelClassName` 写死 `text-[10px]` → #5 红；
 *  - 去掉钉住态（长正文跨阈值即收起）→ #7 红。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SUBAGENT_LONG_BODY_CHARS } from '@shared/subagentTranscript';

import { SubagentResultSectionView, type SubagentResultSectionLabels } from './SubagentResultSectionView';

const LABELS: SubagentResultSectionLabels = {
  collapse: 'COLLAPSE_LABEL',
  expand: (n) => `EXPAND_LABEL_${n}`,
};

/** 正文渲染桩：只记录被要求渲染的原文，并给出可定位的容器。 */
function bodySpy(calls: string[]): (text: string) => ReactNode {
  return (text) => {
    calls.push(text);
    return <div className="md-marker">{text}</div>;
  };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

/** 挂载（同一用例内多次挂载会先卸载上一次，避免 createRoot 泄漏）。 */
async function mount(node: ReactNode): Promise<void> {
  await cleanup();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
}

/** 复用同一实例重渲染（钉住态用例：正文从短变长 / 从长变短）。 */
async function rerender(node: ReactNode): Promise<void> {
  await act(async () => {
    root!.render(node);
  });
}

/** 调用方断言后必须 unmount + remove（测试基建自检要求）。 */
async function cleanup(): Promise<void> {
  if (root) {
    const mounted = root;
    root = null;
    await act(async () => mounted.unmount());
  }
  if (host) {
    host.remove();
    host = null;
  }
}

afterEach(cleanup);

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

const LONG = `LONG_HEAD_${'x'.repeat(SUBAGENT_LONG_BODY_CHARS + 10)}_LONG_TAIL`;

describe('SubagentResultSectionView（跨端唯一实现）', () => {
  it('短正文：标签 + 注入正文直接呈现，无折叠行；chrome/labelClassName 逐字透传', async () => {
    const calls: string[] = [];
    await mount(
      <SubagentResultSectionView
        label="SECTION_LABEL"
        text="SHORT_BODY"
        renderMarkdown={bodySpy(calls)}
        chromeClassName="chrome-x"
        labelClassName="text-[10px]"
        collapsible
        labels={LABELS}
      />,
    );
    const chrome = host!.firstElementChild as HTMLElement;
    expect(chrome.className).toBe('chrome-x');
    const label = chrome.children[0] as HTMLElement;
    expect(label.textContent).toBe('SECTION_LABEL');
    for (const cls of ['mb-1.5', 'font-semibold', 'uppercase', 'tracking-wider', 'text-ink-faint', 'text-[10px]']) {
      expect(label.className).toContain(cls);
    }
    expect(host!.textContent).toContain('SHORT_BODY');
    expect(host!.querySelector('button')).toBeNull();
    expect(calls).toEqual(['SHORT_BODY']);
  });

  it('长正文默认收起：正文不进 DOM、折叠行给出体量；点开展开逐字全文、再点收起', async () => {
    const calls: string[] = [];
    await mount(
      <SubagentResultSectionView
        label="SECTION_LABEL"
        text={LONG}
        renderMarkdown={bodySpy(calls)}
        chromeClassName="chrome-x"
        collapsible
        labels={LABELS}
      />,
    );
    // 收起：正文一个字都没进 DOM（markdown 解析与挂载都被推迟）。
    expect(calls).toEqual([]);
    expect(host!.textContent).not.toContain('LONG_HEAD_');
    const btn = host!.querySelector('button');
    expect(btn, '找不到折叠行').toBeTruthy();
    expect(btn!.textContent).toBe(`EXPAND_LABEL_${LONG.length}`);
    // 收起态行尾 chevron 半透明（hover 才显形），仍与文字同排。
    expect(btn!.querySelector('svg')).toBeTruthy();

    await click(btn!);
    expect(calls).toEqual([LONG]);
    expect(host!.textContent).toContain('LONG_HEAD_');
    expect(host!.textContent).toContain('_LONG_TAIL');
    expect(host!.textContent).toContain('x'.repeat(SUBAGENT_LONG_BODY_CHARS + 10)); // 逐字全文
    expect(host!.querySelector('button')!.textContent).toBe('COLLAPSE_LABEL');

    await click(host!.querySelector('button')!);
    // 收起 = 正文卸载（不是 CSS 裁切），且不再重复调用渲染器。
    expect(host!.textContent).not.toContain('LONG_HEAD_');
    expect(calls).toEqual([LONG]);
    expect(host!.querySelector('button')!.textContent).toBe(`EXPAND_LABEL_${LONG.length}`);
  });

  it('阈值边界：恰好等于 SUBAGENT_LONG_BODY_CHARS 不算长（不引入无谓的一次点击）', async () => {
    const calls: string[] = [];
    const boundary = 'y'.repeat(SUBAGENT_LONG_BODY_CHARS);
    await mount(
      <SubagentResultSectionView label="L" text={boundary} renderMarkdown={bodySpy(calls)} collapsible labels={LABELS} />,
    );
    expect(host!.querySelector('button')).toBeNull();
    expect(calls).toEqual([boundary]);
  });

  it('无 chromeClassName：只出内容（桌面 bare 档，外层不套 div）', async () => {
    const calls: string[] = [];
    await mount(
      <SubagentResultSectionView label="BARE_LABEL" text="BARE_BODY" renderMarkdown={bodySpy(calls)} collapsible labels={LABELS} />,
    );
    const first = host!.firstElementChild as HTMLElement;
    expect(first.tagName).toBe('DIV');
    expect(first.textContent).toBe('BARE_LABEL');
    // 没有 chrome 包装：label 与正文是 host 的两个直接子节点。
    expect(host!.children.length).toBe(2);
    expect((host!.children[1] as HTMLElement).textContent).toBe('BARE_BODY');
  });

  it('labelClassName 缺省：标签只带基础类名（字号由端内注入，不写死）', async () => {
    await mount(
      <SubagentResultSectionView label="L" text="B" renderMarkdown={() => <div>B</div>} collapsible labels={LABELS} />,
    );
    const label = host!.firstElementChild as HTMLElement;
    expect(label.className).toContain('text-ink-faint');
    expect(label.className).not.toContain('text-[10px]');
    expect(label.className).not.toContain('text-[9.5px]');
  });

  it('collapsible=false：段级不折叠，超长正文也恒在 DOM（移动端正文内部折叠的路径）', async () => {
    const calls: string[] = [];
    await mount(
      <SubagentResultSectionView
        label="MOBILE_LABEL"
        text={LONG}
        renderMarkdown={bodySpy(calls)}
        chromeClassName="border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5"
        labelClassName="text-[9.5px]"
        collapsible={false}
        labels={LABELS}
      />,
    );
    expect(host!.querySelector('button')).toBeNull();
    expect(calls).toEqual([LONG]);
    expect(host!.textContent).toContain('LONG_HEAD_');
    expect((host!.firstElementChild as HTMLElement).className).toBe('border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5');
  });

  it('钉住态：短起手的实例跨过阈值不从眼前收起（正文仍在 DOM、折叠行转为收起态）', async () => {
    const calls: string[] = [];
    const view = (text: string): ReactNode => (
      <SubagentResultSectionView label="L" text={text} renderMarkdown={bodySpy(calls)} collapsible labels={LABELS} />
    );
    await mount(view('SHORT_START'));
    expect(host!.querySelector('button')).toBeNull();
    expect(host!.textContent).toContain('SHORT_START');

    await rerender(view(LONG));
    // 跨过阈值：不收起（用户正读到一半），折叠行出现但正文仍平铺。
    expect(host!.textContent).toContain('LONG_HEAD_');
    expect(host!.querySelector('button')!.textContent).toBe('COLLAPSE_LABEL');
  });

  it('钉住态兜底：长起手的实例被复用到短正文时保持展开', async () => {
    const calls: string[] = [];
    const view = (text: string): ReactNode => (
      <SubagentResultSectionView label="L" text={text} renderMarkdown={bodySpy(calls)} collapsible labels={LABELS} />
    );
    await mount(view(LONG));
    expect(host!.textContent).not.toContain('LONG_HEAD_');

    await rerender(view('SHORT_AFTER_LONG'));
    expect(host!.textContent).toContain('SHORT_AFTER_LONG');
    expect(host!.querySelector('button')).toBeNull();
  });
});
