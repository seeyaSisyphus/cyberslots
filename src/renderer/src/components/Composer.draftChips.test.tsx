// @vitest-environment jsdom
/**
 * 桌面 Composer 草稿跨会话往返：行内文件/目录胶囊必须回到原位。
 *
 * 契约：会话 A 输入框里「正文 ↔ 文件/目录胶囊」的穿插顺序是用户输入意图的一部分。
 * 切到会话 B 再切回 A（真实链路里 ChatView 按 key 整树重建，Composer 卸载时把草稿
 * 写回 store、挂载时从 store 恢复）后，输入框 DOM 的有序语义序列必须与切走前逐项
 * 一致 —— 胶囊既不能丢，也不能被压平成「全部正文在前 + 全部胶囊堆在末尾」。
 *
 * 用例只断言真实挂载的 Composer 输入框（[data-composer-input]）里子节点的有序语义
 * 序列（正文段 / 胶囊段，含 dir 标记），不预设任何新的草稿快照字段，也不 mock
 * ChipInput。插入路径走既有入口（FileTree 右键「添加到对话」→
 * chatStore.pendingComposerFiles → Composer effect → ChipInput.insertFileChip），
 * 光标用真实 DOM Range 摆放，与手工点选光标完全同路径。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import Composer from './Composer';

const SID_A = 's-draft-carousel-a';
const SID_B = 's-draft-carousel-b';
/** 会话 A 的正文草稿（三段词，正好能穿插三个目录胶囊）。 */
const DRAFT_A = 'alpha beta gamma';
const DIR_SRC = { name: 'src', path: 'C:\\proj\\src', dir: true };
const DIR_DOCS = { name: 'docs', path: 'C:\\proj\\docs', dir: true };

// Composer 卡宽自适应用 ResizeObserver（jsdom 无）—— 与既有 Composer 用例同款补桩。
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const session = (id: string): SessionMeta => ({
  id,
  engine: 'codex',
  title: id,
  cwd: 'C:\\proj',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

interface Harness {
  container: HTMLDivElement;
  root: Root;
  /** 切会话：key 变化让 Composer 整树重建（与 ChatView 切会话同构）。 */
  switchTo: (sid: string) => void;
}

function mountComposer(sessionId: string): Harness {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (sid: string): void => {
    root.render(<Composer key={sid} sessionId={sid} />);
  };
  act(() => render(sessionId));
  return {
    container,
    root,
    switchTo: (sid) => {
      act(() => render(sid));
    },
  };
}

function inputEl(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('[data-composer-input]')!;
}

/**
 * 输入框子节点的有序语义序列：正文段（去 nbsp、折叠空白、首尾 trim）与胶囊段
 * （name|path|dir）按 DOM 顺序逐项列出，空白文本节点忽略。
 */
function domSequence(el: HTMLElement): string[] {
  const out: string[] = [];
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? '')
        .replace(/\u00A0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text) out.push(`text:${text}`);
      continue;
    }
    if (!(node instanceof HTMLElement)) continue;
    if (node.dataset.chip) {
      out.push(`chip:${node.dataset.name}|${node.dataset.path}|dir=${node.dataset.dir === '1' ? 1 : 0}`);
      continue;
    }
    out.push(`el:${node.tagName}`);
  }
  return out;
}

/** 把 DOM 光标放在 el 内首个含 needle 的文本节点末尾（真实 Range，非记忆落点）。 */
function placeCaretAfterText(el: HTMLElement, needle: string): void {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = node.textContent ?? '';
    const at = data.indexOf(needle);
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at + needle.length);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }
  throw new Error(`正文里找不到 ${needle}`);
}

/**
 * 既有入口：FileTree 右键「添加到对话」写 pendingComposerFiles 信号，
 * Composer 的 effect 消费后在当前光标处插行内胶囊。
 */
function addToChat(sessionId: string, node: { name: string; path: string; dir: boolean }): void {
  act(() => {
    useChatStore.setState((s) => ({
      pendingComposerFiles: {
        ...s.pendingComposerFiles,
        [sessionId]: [...(s.pendingComposerFiles[sessionId] ?? []), node],
      },
    }));
  });
}

/** 在正文 needle 之后插入一颗目录胶囊。 */
function insertDirAfter(h: Harness, sessionId: string, needle: string, node: typeof DIR_SRC): void {
  placeCaretAfterText(inputEl(h.container), needle);
  addToChat(sessionId, node);
}

describe('Composer · 切会话往返后草稿里胶囊与正文的穿插顺序', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
    // 变更栏（useChangedFiles）挂载即拉一次会话变更 —— preload 桥在 jsdom 里
    // 不存在，按需补桩（未列举的 API 统一回落成「已 resolve 的 Promise」）。
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
      { sessionChangesList: vi.fn(async () => []) },
      {
        get: (target, key) =>
          key in target
            ? (target as Record<PropertyKey, unknown>)[key]
            : () => Promise.resolve(undefined),
      },
    );
    useChatStore.setState({
      sessions: [session(SID_A), session(SID_B)],
      activeSessionId: SID_A,
      settings: {
        language: 'zh',
        browserUse: { enabled: false },
        computerUse: false,
        sendKey: 'enter',
      },
      drafts: { [SID_A]: DRAFT_A },
      draftAttachments: {},
      draftSegments: {},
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

  it('切到会话 B 再切回 A：目录胶囊仍留在正文之间的原位置', () => {
    const h = mountComposer(SID_A);

    // ── 会话 A：正文 alpha / beta / gamma 之间各插一颗目录胶囊；第三颗重复引用 src ──
    insertDirAfter(h, SID_A, 'alpha', DIR_SRC);
    insertDirAfter(h, SID_A, 'beta', DIR_DOCS);
    insertDirAfter(h, SID_A, 'gamma', DIR_SRC);

    const before = domSequence(inputEl(h.container));
    // 先钉住「切走前」的形态：三颗目录胶囊确实穿插在正文之间（而不是挤成一堆）。
    expect(before).toEqual([
      'text:alpha',
      'chip:src|C:\\proj\\src|dir=1',
      'text:beta',
      'chip:docs|C:\\proj\\docs|dir=1',
      'text:gamma',
      'chip:src|C:\\proj\\src|dir=1',
    ]);

    // ── 切到会话 B，再切回 A（Composer 卸载写草稿 → 重新挂载恢复草稿）──
    h.switchTo(SID_B);
    h.switchTo(SID_A);

    const after = domSequence(inputEl(h.container));
    expect(after, '切回会话后胶囊必须回到与正文相同的穿插位置').toEqual(before);

    act(() => h.root.unmount());
  });

  it('快照恢复 + 快照之外的两颗新增选区：批量补插不被逐颗剪枝，三方对账一致', () => {
    const mkSel = (i: number) => ({
      id: `sel-new-${i}`,
      path: `C:\\proj\\src\\f${i}.ts`,
      fileName: `f${i}.ts`,
      ext: 'ts',
      startLine: 1,
      endLine: 2,
      text: `line-${i}`,
    });
    const h = mountComposer(SID_A);
    // 先在 A 形成一份含正文的既有快照（真实卸载写回，而非手工预置）。
    h.switchTo(SID_B);
    expect(useChatStore.getState().draftSegments[SID_A]).toBeTruthy();

    // 切走期间为 A 新增两颗选区：切回时它们是「快照之外」需要补插的选区。
    const sels = [0, 1].map(mkSel);
    act(() => {
      useChatStore.setState((s) => ({ selections: { ...s.selections, [SID_A]: sels } }));
    });
    h.switchTo(SID_A);

    const el = inputEl(h.container);
    const selChips = Array.from(el.querySelectorAll<HTMLElement>('[data-selid]')).map((n) => n.dataset.selid);
    expect(selChips, '两颗快照外选区必须全部补插').toEqual(['sel-new-0', 'sel-new-1']);
    expect(useChatStore.getState().selections[SID_A]?.map((s) => s.id)).toEqual(['sel-new-0', 'sel-new-1']);

    const snapshotIds = () => {
      const snap = useChatStore.getState().draftSegments[SID_A];
      return snap?.segments.flatMap((s) => (s.type === 'sel' ? [s.id] : [])) ?? [];
    };
    // 再次 A→B→A：DOM、store、重存快照三方 id 一致。
    h.switchTo(SID_B);
    h.switchTo(SID_A);
    expect(Array.from(inputEl(h.container).querySelectorAll<HTMLElement>('[data-selid]')).map((n) => n.dataset.selid))
      .toEqual(['sel-new-0', 'sel-new-1']);
    expect(useChatStore.getState().selections[SID_A]?.map((s) => s.id)).toEqual(['sel-new-0', 'sel-new-1']);
    expect(snapshotIds()).toEqual(['sel-new-0', 'sel-new-1']);

    act(() => h.root.unmount());
  });

  it('选区胶囊被新胶囊替换：事务结束后的最终对账把旧选区从 store 摘除', () => {
    const oldSel = {
      id: 'sel-old',
      path: 'C:\\proj\\src\\old.ts',
      fileName: 'old.ts',
      ext: 'ts',
      startLine: 1,
      endLine: 2,
      text: 'old',
    };
    act(() => {
      useChatStore.setState((s) => ({ selections: { ...s.selections, [SID_A]: [oldSel] } }));
    });
    const h = mountComposer(SID_A);
    expect(Array.from(inputEl(h.container).querySelectorAll<HTMLElement>('[data-selid]')).map((n) => n.dataset.selid))
      .toEqual(['sel-old']);

    // 选中旧胶囊整体（真实 Range），再添加新选区 → 插入的 deleteContents 删除旧胶囊。
    const oldChip = inputEl(h.container).querySelector<HTMLElement>('[data-selid="sel-old"]')!;
    const range = document.createRange();
    range.setStartBefore(oldChip);
    range.setEndAfter(oldChip);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    act(() => {
      useChatStore.getState().addSelection(SID_A, {
        id: 'sel-new',
        path: 'C:\\proj\\src\\new.ts',
        fileName: 'new.ts',
        ext: 'ts',
        startLine: 3,
        endLine: 4,
        text: 'new',
      });
    });

    expect(Array.from(inputEl(h.container).querySelectorAll<HTMLElement>('[data-selid]')).map((n) => n.dataset.selid))
      .toEqual(['sel-new']);
    expect(useChatStore.getState().selections[SID_A]?.map((s) => s.id), '不可见的旧选区不得残留在 store')
      .toEqual(['sel-new']);

    act(() => h.root.unmount());
  });
});
