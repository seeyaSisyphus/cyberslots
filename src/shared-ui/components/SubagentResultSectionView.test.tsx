// @vitest-environment jsdom
/**
 * shared-ui SubagentResultSectionView DOM/行为契约（跨端唯一实现的搬移保真锚点）：
 * - 标签只来自注入的 `label`（共享层禁 useT）；
 * - 正文**只经 `renderMarkdown` 注入**（共享层不直接渲染 markdown、不带正文容器类名：
 *   桌面正文容器必须自带 `.md-body.max-h-60`，移动端正文容器不带 `md-body`）；
 * - `chromeClassName` 缺省 = 只出内容（桌面 bare 档）；给了才套外层 chrome；
 * - `labelClassName` 追加在标签基础类名之后（桌面 10px / 移动 9.5px，刻意不统一）；
 * - 长短正文一律直接全文渲染，不再出现「展开长正文」折叠钮。
 *
 * 能红自检（契约 203）：
 *  - 把长正文重新收起不进 DOM → #2 红；
 *  - 把 `chromeClassName` 缺省时仍套一层 div → #3 红；
 *  - 把 `labelClassName` 写死 `text-[10px]` → #4 红。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SubagentResultSectionView } from './SubagentResultSectionView';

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

const LONG = `LONG_HEAD_${'x'.repeat(18_000)}_LONG_TAIL`;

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

  it('长正文同样直接逐字全文呈现，不折成按钮', async () => {
    const calls: string[] = [];
    await mount(
      <SubagentResultSectionView
        label="SECTION_LABEL"
        text={LONG}
        renderMarkdown={bodySpy(calls)}
        chromeClassName="chrome-x"
      />,
    );
    expect(host!.querySelector('button')).toBeNull();
    expect(calls).toEqual([LONG]);
    expect(host!.textContent).toContain('LONG_HEAD_');
    expect(host!.textContent).toContain('_LONG_TAIL');
    expect(host!.textContent).toContain('x'.repeat(18_000));
  });

  it('无 chromeClassName：只出内容（桌面 bare 档，外层不套 div）', async () => {
    const calls: string[] = [];
    await mount(
      <SubagentResultSectionView label="BARE_LABEL" text="BARE_BODY" renderMarkdown={bodySpy(calls)} />,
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
      <SubagentResultSectionView label="L" text="B" renderMarkdown={() => <div>B</div>} />,
    );
    const label = host!.firstElementChild as HTMLElement;
    expect(label.className).toContain('text-ink-faint');
    expect(label.className).not.toContain('text-[10px]');
    expect(label.className).not.toContain('text-[9.5px]');
  });

  it('移动端段级样式透传：9.5px 标签与底衬 chrome 逐字保留', async () => {
    const calls: string[] = [];
    await mount(
      <SubagentResultSectionView
        label="MOBILE_LABEL"
        text={LONG}
        renderMarkdown={bodySpy(calls)}
        chromeClassName="border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5"
        labelClassName="text-[9.5px]"
      />,
    );
    expect(host!.querySelector('button')).toBeNull();
    expect(calls).toEqual([LONG]);
    expect(host!.textContent).toContain('LONG_HEAD_');
    expect((host!.firstElementChild as HTMLElement).className).toBe('border-t border-line/60 bg-bg-canvas/40 px-3 py-2.5');
  });
});
