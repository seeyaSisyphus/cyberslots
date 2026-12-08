// @vitest-environment jsdom
/**
 * 桌面 Composer「原地上浮放大」落点保真、胶囊拓扑不丢失与快捷收放契约：
 * 1. 从 + 菜单触发原地上浮时，复用同一个 ChipInput DOM 节点，精准恢复实时选区或记忆落点，无落点时落文末；
 * 2. 行内文件胶囊穿插在正文中段时，原地上浮编辑与收起全程保持原位（彻底根除旧弹窗拍平胶囊到文末缺陷）；
 * 3. 内容超出 3 行浮现右上角放大钮（mousedown 防失焦），上浮态切换为收起钮，发送后自动复位收起。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import Composer from './Composer';
import { resolveDesktopComposerClasses } from './ComposerExpandShell';
import { COMPOSER_INPUT_PX } from './chatColumnLayout';
import { TREE_NODE_MIME } from './workspace/FileTree';
const SID = 's-expand-caret';
const DRAFT = 'hello world';
const EXPAND_LABEL = '放大输入框';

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

const roots = new Set<Root>();

function mountComposer(): Harness {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.add(root);
  const origUnmount = root.unmount.bind(root);
  root.unmount = () => {
    roots.delete(root);
    origUnmount();
  };
  act(() => {
    root.render(<Composer sessionId={SID} />);
  });
  return { container, root };
}

function inputEl(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('[data-composer-input]')!;
}

function isExpanded(container: HTMLElement): boolean {
  return container.querySelector('[data-composer-expanded="1"]') !== null;
}

/** 点 + 菜单里的「放大输入框」，返回原位上浮后的同一个 ChipInput 节点。 */
function openExpandFromMenu(container: HTMLElement): HTMLElement {
  const before = inputEl(container);
  const plus = Array.from(container.querySelectorAll('button')).find((b) =>
    b.querySelector('svg.lucide-plus'),
  );
  expect(plus, '+ 菜单按钮未渲染').toBeTruthy();
  act(() => plus!.click());
  const item = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes(EXPAND_LABEL),
  );
  expect(item, '「放大输入框」菜单项未渲染').toBeTruthy();
  act(() => item!.click());
  expect(isExpanded(container), '点击菜单后未进入原地上浮态').toBe(true);
  const after = inputEl(container);
  expect(after).toBe(before);
  return after;
}

function setCaret(node: Node, offset: number): void {
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

/** 读取当前 window Selection 相对 ChipInput 根节点的纯文本偏移。 */
function currentCaretOffset(el: HTMLElement): number | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return null;
  const r = sel.getRangeAt(0);
  const probe = document.createRange();
  probe.selectNodeContents(el);
  probe.setEnd(r.startContainer, r.startOffset);
  return probe.toString().length;
}

describe('Composer · 原地上浮的光标保真、胶囊不拍平与收放闭环', () => {
  const sessionPromptMock = vi.fn(async () => undefined);

  beforeEach(() => {
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
    sessionPromptMock.mockClear();
    Reflect.set(
      window,
      'cyberslots',
      new Proxy(
        {
          sessionChangesList: vi.fn(async () => []),
          sessionPrompt: sessionPromptMock,
        },
        {
          get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
        },
      ),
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
      activeSessionId: SID,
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
    for (const root of Array.from(roots)) {
      act(() => root.unmount());
    }
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
  });

  it('框内已有光标：从 + 菜单原地上浮后焦点与光标停在同一偏移', () => {
    const h = mountComposer();
    const el = inputEl(h.container);
    const text = el.firstChild as Text;
    expect(text.textContent).toBe(DRAFT);
    setCaret(text, 5);
    document.dispatchEvent(new Event('selectionchange'));

    const expandedEl = openExpandFromMenu(h.container);
    expect(document.activeElement).toBe(expandedEl);
    expect(currentCaretOffset(expandedEl)).toBe(5);

    act(() => h.root.unmount());
  });

  it('焦点已离开输入框：从 + 菜单原地上浮后恢复记忆的最后落点', () => {
    const h = mountComposer();
    const el = inputEl(h.container);
    const text = el.firstChild as Text;
    setCaret(text, 5);
    document.dispatchEvent(new Event('selectionchange'));
    window.getSelection()!.removeAllRanges();

    const expandedEl = openExpandFromMenu(h.container);
    expect(document.activeElement).toBe(expandedEl);
    expect(currentCaretOffset(expandedEl)).toBe(5);

    act(() => h.root.unmount());
  });

  it('无可用落点（恢复草稿尚未点击过）：原地上浮聚焦到文本末尾而非开头 0', () => {
    const h = mountComposer();
    window.getSelection()!.removeAllRanges();

    const expandedEl = openExpandFromMenu(h.container);
    expect(document.activeElement).toBe(expandedEl);
    expect(currentCaretOffset(expandedEl)).toBe(DRAFT.length);

    act(() => h.root.unmount());
  });

  it('行内文件胶囊穿插在正文中段时，原地上浮编辑与收起后胶囊顺序原位保真', () => {
    const h = mountComposer();
    const el = inputEl(h.container);
    const text = el.firstChild as Text;
    setCaret(text, 5);
    document.dispatchEvent(new Event('selectionchange'));

    const dropEv = new Event('drop', { bubbles: true, cancelable: true });
    Reflect.set(dropEv, 'dataTransfer', {
      getData: (mime: string): string =>
        mime === TREE_NODE_MIME ? JSON.stringify({ name: 'app.ts', path: 'C:\\proj\\app.ts', dir: false }) : '',
    });
    act(() => {
      el.dispatchEvent(dropEv);
    });

    const chipBefore = el.querySelector<HTMLElement>('[data-filepath]');
    expect(chipBefore, '文件胶囊未能插入').not.toBeNull();

    openExpandFromMenu(h.container);
    const chipDuring = el.querySelector<HTMLElement>('[data-filepath]');
    expect(chipDuring).toBe(chipBefore);
    expect(el.lastChild?.textContent?.endsWith('world')).toBe(true);

    const collapseBtn = h.container.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!;
    expect(collapseBtn).not.toBeNull();
    act(() => collapseBtn.click());
    expect(isExpanded(h.container)).toBe(false);
    expect(el.querySelector('[data-filepath]')).toBe(chipBefore);
    expect(el.lastChild?.textContent?.endsWith('world')).toBe(true);

    act(() => h.root.unmount());
  });

  it('超出 3 行在底栏工具条浮现快捷放大钮（mousedown 防失焦、零右上角遮挡），发送后自动收起原地上浮态', () => {
    useChatStore.setState({ drafts: { [SID]: '1\n2\n3' } } as never);
    const h = mountComposer();
    expect(h.container.querySelector(`button[aria-label="${EXPAND_LABEL}"]`)).toBeNull();

    act(() => h.root.unmount());
    useChatStore.setState({ drafts: { [SID]: '1\n2\n3\n4' } } as never);
    const h2 = mountComposer();

    const barExpand = h2.container.querySelector<HTMLButtonElement>(`button[aria-label="${EXPAND_LABEL}"]`);
    expect(barExpand, '达到 4 行应在底栏工具区浮现快捷放大按钮').not.toBeNull();
    expect(h2.container.querySelector('.right-2.top-2'), '输入框右上角严禁渲染浮动按钮或折角弧线遮挡文字').toBeNull();
    const sendBtn = h2.container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(barExpand!.parentElement, '放大按钮应与发送按钮同处底栏工具区').toBe(sendBtn.parentElement);

    const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      barExpand!.dispatchEvent(md);
    });
    expect(md.defaultPrevented, '底栏放大按钮 mousedown 应阻止默认失焦').toBe(true);

    act(() => barExpand!.click());
    expect(isExpanded(h2.container)).toBe(true);
    const collapseBtn = h2.container.querySelector<HTMLButtonElement>('button[aria-label="收起"]');
    expect(collapseBtn).not.toBeNull();
    expect(collapseBtn!.className, '展开后底栏折叠按钮应呈现黄色强调态').toContain('text-accent');
    expect(collapseBtn!.className).toContain('bg-accent-soft');
    expect(collapseBtn!.parentElement, '展开后收起按钮同样位于底栏工具区').toBe(sendBtn.parentElement);
    expect(h2.container.querySelector('.right-2.top-2'), '展开态右上角同样零浮动按钮遮挡文字').toBeNull();

    act(() => sendBtn.click());
    expect(isExpanded(h2.container)).toBe(false);

    act(() => h2.root.unmount());
  });

  it('排版层彻底移除 pr-11 与右上角角标：全生命周期保持严格对齐的 COMPOSER_INPUT_PX，收放按钮收敛至底栏工具条', () => {
    // 1. 各类状态（无论是否有图片、无论是否展开、无论是否浮现放大按钮），inputClass 均零 pr-11 且包含 COMPOSER_INPUT_PX
    const c1 = resolveDesktopComposerClasses({ expanded: false, showCornerToggle: false, archived: false, hasImages: false });
    const c2 = resolveDesktopComposerClasses({ expanded: false, showCornerToggle: true, archived: false, hasImages: false });
    const c3 = resolveDesktopComposerClasses({ expanded: true, showCornerToggle: true, archived: false, hasImages: false });
    const c4 = resolveDesktopComposerClasses({ expanded: true, showCornerToggle: true, archived: false, hasImages: true });
    for (const c of [c1, c2, c3, c4]) {
      expect(c.inputClass).not.toContain('pr-11');
      expect(c.inputClass).toContain(COMPOSER_INPUT_PX);
      expect(c.imagesRowClass).not.toContain('pr-11');
    }

    // 2. DOM 实测：达到 4 行在底栏渲染 Maximize2 按钮，无右上角绝对定位遮挡层
    useChatStore.setState({ drafts: { [SID]: '1\n2\n3\n4' } } as never);
    const h = mountComposer();
    const btn = h.container.querySelector<HTMLButtonElement>(`button[aria-label="${EXPAND_LABEL}"]`)!;
    expect(btn).not.toBeNull();
    expect(btn.querySelector('svg'), '底栏未展开长文态应直接渲染清晰的 Maximize2 图标').not.toBeNull();
    expect(h.container.querySelector('.right-2.top-2')).toBeNull();
    const chipInput = h.container.querySelector('[data-composer-input]')!;
    expect(chipInput.className).not.toContain('pr-11');
    expect(chipInput.className).toContain(COMPOSER_INPUT_PX);
    act(() => h.root.unmount());
  });

  it('上浮与收起双 rAF 阻尼高度过渡：TopRails 全程原位零卸载不闪烁、支持半途反向打断、落定清除内联过渡', () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    let nextRafId = 1;
    const activeRafs = new Map<number, FrameRequestCallback>();
    window.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      const id = nextRafId++;
      activeRafs.set(id, cb);
      rafQueue.push(cb);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number): void => {
      activeRafs.delete(id);
    }) as typeof window.cancelAnimationFrame;

    const flushDoubleRaf = (): void => {
      for (let step = 0; step < 2; step++) {
        const batch = rafQueue.splice(0, rafQueue.length);
        act(() => {
          for (const cb of batch) {
            const entry = [...activeRafs.entries()].find(([, fn]) => fn === cb);
            if (entry) {
              activeRafs.delete(entry[0]);
              cb(performance.now());
            }
          }
        });
      }
    };

    try {
      useChatStore.setState({
        drafts: { [SID]: '1\n2\n3\n4' },
        queues: { [SID]: [{ id: 'q-1', text: '待发消息', createdAt: 1 }] },
      } as never);
      const h = mountComposer();
      const editor = inputEl(h.container);
      const frame = h.container.querySelector<HTMLElement>('[data-composer-frame]')!;
      const railBefore = frame.firstElementChild as HTMLElement;
      expect(railBefore, 'TopRails 应已挂载在输入框正上方').not.toBeNull();
      expect(railBefore.textContent).toContain('待发消息');

      const slot = h.container.querySelector<HTMLElement>('[data-composer-phase]')!;
      expect(slot.dataset.composerPhase).toBe('collapsed');

      let hostHeight = 620;
      Object.defineProperty(h.container, 'clientHeight', {
        get: () => hostHeight,
        configurable: true,
      });
      let midFlightHeight = 280;
      slot.getBoundingClientRect = () =>
        ({
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 760,
          bottom: slot.dataset.composerMeasure === '1' ? 132 : midFlightHeight,
          width: 760,
          height: slot.dataset.composerMeasure === '1' ? 132 : midFlightHeight,
          toJSON: () => ({}),
        }) as DOMRect;

      const fireHeightEnd = (): void => {
        const ev = Object.assign(new Event('transitionend', { bubbles: true }), {
          propertyName: 'height',
        });
        act(() => {
          slot.dispatchEvent(ev);
        });
      };

      // 1. 点击展开 → 首帧锁定起始高度 132px（transition: none），双 rAF 后向 600px（620 - 20）插值；TopRails 原位不卸载
      const expandBtn = h.container.querySelector<HTMLButtonElement>(`button[aria-label="${EXPAND_LABEL}"]`)!;
      act(() => expandBtn.click());
      expect(slot.dataset.composerPhase).toBe('expanding');
      expect(slot.dataset.composerFloating).toBe('1');
      expect(slot.style.transition).toBe('none');
      expect(slot.style.height).toBe('132px');
          const backdrop = h.container.querySelector<HTMLElement>('[data-composer-backdrop]')!;
          expect(backdrop.style.opacity).toBe('0');
          expect(backdrop.className, '桌面背景遮罩必须为 z-20').toContain('z-20');
          expect(slot.className, '桌面输入框卡片必须为 z-30 严格浮于遮罩之上').toContain('z-30');
          expect(frame.firstElementChild, '展开期间 TopRails 严禁从 DOM 卸载').toBe(railBefore);

      flushDoubleRaf();
      expect(slot.style.height).toBe('600px');
      expect(slot.style.transition).toContain('cubic-bezier(0.32, 0.72, 0, 1)');
      expect(backdrop.style.opacity).toBe('1');

      // 2. 过渡落定 → 进入 expanded 静止态，切换为 calc(100% - 20px)（顶缘贴内容区上缘；窗口纵向缩放 0ms 瞬时跟随且点击收起不坍塌）
      fireHeightEnd();
      expect(slot.dataset.composerPhase).toBe('expanded');
      expect(
        slot.style.height,
        '展开落定态绑定 calc(100% - 20px) 随窗口缩放自适应且收起点击瞬间不坍塌',
      ).toBe('calc(100% - 20px)');
      expect(slot.style.transition).toBe('');
      expect(frame.firstElementChild, '展开落定态 TopRails 保持原 DOM 实例').toBe(railBefore);
      expect(inputEl(h.container)).toBe(editor);

      // 3. 点击收起 → 首帧锁定 600px，双 rAF 后平滑回落至 132px，TopRails 全程留在原位零闪烁
      const collapseBtn = h.container.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!;
      act(() => collapseBtn.click());
      expect(isExpanded(h.container)).toBe(false);
      expect(slot.dataset.composerPhase).toBe('collapsing');
      expect(slot.dataset.composerFloating).toBe('1');
      expect(slot.style.transition).toBe('none');
      expect(slot.style.height).toBe('600px');
      flushDoubleRaf();
      expect(slot.style.height).toBe('132px');
      expect(slot.style.transition).toContain('cubic-bezier(0.32, 0.72, 0, 1)');
      expect(backdrop.style.opacity).toBe('0');
      expect(frame.firstElementChild).toBe(railBefore);

      // 4. 收起半途（280px）再次点击展开 → 无缝从当前半空高度反向进入 expanding
      midFlightHeight = 280;
      const reExpandBtn = h.container.querySelector<HTMLButtonElement>(`button[aria-label="${EXPAND_LABEL}"]`)!;
      act(() => reExpandBtn.click());
      expect(slot.dataset.composerPhase).toBe('expanding');
      expect(slot.style.height).toBe('280px');
      flushDoubleRaf();
      expect(slot.style.height).toBe('600px');
      fireHeightEnd();
      expect(slot.dataset.composerPhase).toBe('expanded');

      // 5. 再次收起并播完动画 → transitionend 落定瞬间（React 提交 collapsed 前）必须锁住 132px 防单帧闪烁，提交后原子清空 height 并保持 flex-col 布局树稳定
      hostHeight = 620;
      expect(slot.className, '收缩态卡片应保持 flex-col 避免收起结束重建布局树').toContain('flex-col');
      act(() => h.container.querySelector<HTMLButtonElement>('button[aria-label="收起"]')!.click());
      expect(slot.dataset.composerPhase).toBe('collapsing');
      flushDoubleRaf();
      let settleFrameHeight: string | undefined;
      let settleFrameFloating: string | undefined;
      slot.addEventListener(
        'transitionend',
        () => {
          settleFrameHeight = slot.style.height;
          settleFrameFloating = slot.dataset.composerFloating;
        },
        { once: true },
      );
      fireHeightEnd();
      expect(settleFrameFloating, 'transitionend 同步回调期 React 尚未卸载 floating').toBe('1');
      expect(
        settleFrameHeight,
        '收起 transitionend 落定瞬间（floating 尚未卸载前）严禁提前清空 height 导致多行文本撑开闪烁',
      ).toBe('132px');
      expect(slot.dataset.composerPhase).toBe('collapsed');
      expect(slot.dataset.composerFloating).toBeUndefined();
      expect(slot.style.height, 'React 提交 collapsed 卸载 floating 的同一帧原子清空内联 height').toBe('');
      expect(slot.className).toContain('flex-col');
      expect(h.container.querySelector('[data-composer-backdrop]')).toBeNull();
      expect(frame.firstElementChild, '收起完成后 TopRails 仍是同一 DOM 实例（零重播闪烁）').toBe(railBefore);
      expect(inputEl(h.container)).toBe(editor);

      act(() => h.root.unmount());
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
    }
  });

  it('expand=menu 原地上浮后再次打开 + 菜单：收起图标高亮 text-accent 并可点击收起', () => {
    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings,
        composerLayout: { desktop: { placements: { expand: 'menu' } } },
      },
    } as never);
    const h = mountComposer();
    openExpandFromMenu(h.container);

    const plus = Array.from(h.container.querySelectorAll('button')).find((b) => b.querySelector('svg.lucide-plus'))!;
    act(() => plus.click());
    const menuCollapseBtn = Array.from(h.container.querySelectorAll('button')).find(
      (b) => !b.hasAttribute('aria-label') && (b.textContent ?? '').includes('收起'),
    );
    expect(menuCollapseBtn, '展开后 + 菜单应展示收起条目').toBeTruthy();
    const iconSvg = menuCollapseBtn!.querySelector('svg');
    const iconClass = iconSvg?.getAttribute('class') ?? '';
    expect(iconClass).toContain('text-accent');
    expect(iconClass).toMatch(/lucide-minimize/);

    act(() => menuCollapseBtn!.click());
    expect(isExpanded(h.container)).toBe(false);
  });
});
