// @vitest-environment jsdom
/**
 * 「展开为大输入框」落点搬运契约（桌面）：
 * 点开 + 菜单的「展开为大输入框」时，弹窗光标必须跟随原 ChipInput 的落点
 * （含焦点已移走时记忆的最后落点）；没有可用落点才落末尾 —— 绝不能像
 * <textarea autoFocus> 的默认行为那样恒落在开头。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import Composer from './Composer';

const SID = 's-expand-caret';
const DRAFT = 'hello world';
const EXPAND_LABEL = '展开为大输入框';

// Composer 卡宽自适应用 ResizeObserver（jsdom 无）—— 与 UsageView 用例同款补桩。
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

interface Harness {
  container: HTMLDivElement;
  root: Root;
}

function mountComposer(): Harness {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<Composer sessionId={SID} />);
  });
  return { container, root };
}

function inputEl(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('[data-composer-input]')!;
}

/** 点 + 菜单里的「展开为大输入框」，返回大输入框 textarea。 */
function openExpand(container: HTMLElement): HTMLTextAreaElement {
  const plus = Array.from(container.querySelectorAll('button')).find((b) =>
    b.querySelector('svg.lucide-plus'),
  );
  expect(plus, '+ 菜单按钮未渲染').toBeTruthy();
  act(() => plus!.click());
  const item = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(EXPAND_LABEL),
  );
  expect(item, '「展开为大输入框」菜单项未渲染').toBeTruthy();
  act(() => item!.click());
  const ta = container.querySelector<HTMLTextAreaElement>('textarea');
  expect(ta, '长文输入框未渲染').not.toBeNull();
  return ta!;
}

function setCaret(node: Node, offset: number): void {
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

describe('Composer · 展开为大输入框的光标落点', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
    // 变更栏（useChangedFiles）挂载即拉一次会话变更 —— preload 桥在 jsdom 里不
    // 存在，这里按需补桩（未列举的 API 统一回落成「已 resolve 的 Promise」）。
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
      { sessionChangesList: vi.fn(async () => []) },
      {
        get: (target, key) =>
          key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
      },
    );
    useChatStore.setState({
      settings: {
        language: 'zh',
        browserUse: { enabled: false },
        computerUse: false,
        sendKey: 'enter',
      },
      sessions: [
        {
          id: SID,
          engine: 'codex',
          title: 't',
          cwd: 'C:\\proj',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 0,
          updatedAt: 0,
          pinned: false,
        },
      ],
      drafts: { [SID]: DRAFT },
      draftAttachments: {},
      selections: {},
      ui: {},
      goals: {},
      composerDrafts: {},
      pendingComposerFiles: {},
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
      sending: {},
      cancelling: {},
      dispatching: {},
      undoing: {},
    } as never);
  });

  afterEach(() => {
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
  });

  it('原输入框有光标：大输入框落在同一偏移（而不是开头）', () => {
    const h = mountComposer();
    const el = inputEl(h.container);
    // 草稿 'hello world' 由受控 value 回填成单个文本节点。
    const text = el.firstChild as Text;
    expect(text.textContent).toBe(DRAFT);
    setCaret(text, 5); // 'hello| world'

    const ta = openExpand(h.container);
    expect(ta.value).toBe(DRAFT);
    expect(ta.selectionStart).toBe(5);
    expect(ta.selectionEnd).toBe(5);
    expect(document.activeElement).toBe(ta); // autoFocus 仍在同一提交内生效

    act(() => h.root.unmount());
  });

  it('焦点已离开输入框：跟随记忆的最后落点', () => {
    const h = mountComposer();
    const el = inputEl(h.container);
    const text = el.firstChild as Text;
    setCaret(text, 5);
    // 真实浏览器里移动光标会派发 selectionchange（ChipInput 据此记住落点）。
    document.dispatchEvent(new Event('selectionchange'));
    // 点 + 按钮前文档选区已离开输入框（这里显式模拟焦点移走）。
    window.getSelection()!.removeAllRanges();

    const ta = openExpand(h.container);
    expect(ta.selectionStart).toBe(5);

    act(() => h.root.unmount());
  });

  it('无可用落点：落末尾（而非开头）', () => {
    const h = mountComposer();
    window.getSelection()!.removeAllRanges();

    const ta = openExpand(h.container);
    expect(ta.value).toBe(DRAFT);
    expect(ta.selectionStart).toBe(DRAFT.length);
    expect(ta.selectionEnd).toBe(DRAFT.length);

    act(() => h.root.unmount());
  });
});
