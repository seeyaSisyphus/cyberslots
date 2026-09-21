// @vitest-environment jsdom
/**
 * 桌面 Composer「全选剪切带图」的**失败语义** —— 剪切只能在复制**真的落地后**生效。
 *
 * 此前是先清图片附件、再异步写剪贴板；而兜底那句 `copyText('')` 在 `clipboard.ts`
 * 的空串守卫下返回 false。纯图片输入（text 为空 —— 恰好就是 cut 能走通的那种情形：
 * ChipInput 的 isEmpty 分支）一旦富路径失败，就真的变成「图没了、剪贴板也空」，
 * 而代码注释声称防住的正是这一条。本用例钉住：**失败时附件留在原处**。
 *
 * 走真实入口：FileTree 拖拽（TREE_NODE_MIME）→ 图片附件；无文本无胶囊时按
 * `ChipInput` 的 isEmpty 分支视作「全选」，cut 事件交父组件异步写剪贴板。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import Composer from './Composer';
import { TREE_NODE_MIME } from './workspace/FileTree';

const SID = 's-cut-img';
const IMG = { name: 'shot.png', path: 'C:\\ws\\shot.png', dir: false };

const session = (id: string): SessionMeta => ({
  id,
  engine: 'codex',
  title: id,
  cwd: 'C:\\ws',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

let container: HTMLDivElement;
let root: Root;

const inputEl = (): HTMLElement => container.querySelector<HTMLElement>('[data-composer-input]')!;

/** 真实入口：FileTree 内部拖拽 → 工作区图片进附件（无 File 对象）。 */
function dropImage(): void {
  const ev = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
  ev.dataTransfer = {
    getData: (mime: string): string => (mime === TREE_NODE_MIME ? JSON.stringify(IMG) : ''),
  };
  act(() => {
    inputEl().dispatchEvent(ev);
  });
}

/** 全选剪切：无文本无胶囊 → ChipInput 视作「全选」（isEmpty 分支）。 */
function cutAll(): void {
  const input = inputEl();
  const range = document.createRange();
  range.selectNodeContents(input);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  act(() => {
    input.dispatchEvent(new Event('cut', { bubbles: true, cancelable: true }));
  });
}

/** 缩略图存在与否 = 图片附件是否还在（ImageThumb 用 name 作 title）。 */
const thumb = (): Element | null => container.querySelector('[title="shot.png"]');

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  document.body.innerHTML = '';
  window.getSelection()?.removeAllRanges();
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    { sessionChangesList: vi.fn(async () => []) },
    {
      get: (target, key) =>
        key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
    },
  );
  // 剪贴板整体不可用（非安全上下文 / 权限被拒）→ 富路径与纯文本兜底都失败。
  // 这正是修复前会静默丢图的那条路径。
  Reflect.deleteProperty(navigator, 'clipboard');

  useChatStore.setState({
    sessions: [session(SID)],
    activeSessionId: SID,
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey: 'enter',
    },
    drafts: { [SID]: '' },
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

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(<Composer key={SID} sessionId={SID} />);
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.getSelection()?.removeAllRanges();
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('Composer 全选剪切带图', () => {
  it('复制失败（剪贴板不可用）时附件留在原处，不静默丢失', async () => {
    dropImage();
    await flush();
    expect(thumb(), '图片附件未能进入输入框（拖拽入口变了？）').not.toBeNull();

    cutAll();
    await flush();

    // 判别点：把「清附件」挪回 copyRich 之前（即修复前的顺序），这里会变 null。
    expect(thumb(), '复制没成功却把附件清了 —— 「图没了、剪贴板也空」').not.toBeNull();
  });
});
