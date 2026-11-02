// @vitest-environment jsdom
/**
 * 桌面 Composer「原地上浮放大」下的图片草稿与层叠交互契约：
 * - 放大前后复用同一个 ChipInput 实例（零第二套弹窗编辑器）；
 * - 图片草稿缩略图就地保留在卡片顶端，可删、可点开灯箱，纯图片（无文本）可发送；
 * - 灯箱打开时按 Esc 先关灯箱、保留原地上浮态，再按 Esc 才收起上浮框；
 * - 上浮态 Ctrl+V 粘贴图片直入同一份草稿行。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import Composer from './Composer';
import { TREE_NODE_MIME } from './workspace/FileTree';

const SID = 's-expand-img';
const IMG = { name: 'shot.png', path: 'C:\\ws\\shot.png', dir: false };

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

let container: HTMLDivElement;
let root: Root;

const inputEl = (): HTMLElement => container.querySelector<HTMLElement>('[data-composer-input]')!;
const expandedHost = (): HTMLElement | null => container.querySelector<HTMLElement>('[data-composer-expanded="1"]');
const thumbIn = (scope: ParentNode): Element | null => scope.querySelector('[title="shot.png"]');

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** 点 + 菜单里的「展开为大输入框」，验证原地上浮激活且返回同一编辑宿主。 */
function openExpand(): HTMLElement {
  const before = inputEl();
  const plus = Array.from(container.querySelectorAll('button')).find((b) =>
    b.querySelector('svg.lucide-plus'),
  )!;
  act(() => plus.click());
  const item = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('展开为大输入框'),
  )!;
  act(() => item.click());
  expect(expandedHost(), 'Composer 未进入原地上浮态').not.toBeNull();
  const after = inputEl();
  expect(after, '原地上浮不应卸载重建 ChipInput').toBe(before);
  return after;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  document.body.innerHTML = '';
  Reflect.set(
    window,
    'cyberslots',
    new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,SHOT'),
        attachmentSaveTemp: vi.fn(async () => 'C:\\tmp\\clip.png'),
      },
      {
        get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
      },
    ),
  );
  const meta: SessionMeta = {
    id: SID,
    engine: 'codex',
    title: 't',
    cwd: 'C:\\ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  };
  useChatStore.setState({
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey: 'enter',
    },
    sessions: [meta],
    activeSessionId: SID,
    drafts: {},
    draftSegments: {},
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
});

describe('Composer 原地上浮态下的图片草稿与灯箱协同', () => {
  it('原地上浮后就地保留缩略图与底栏发送钮；灯箱 Esc 分级关闭；删除即出列', async () => {
    const dropEv = new Event('drop', { bubbles: true, cancelable: true });
    Reflect.set(dropEv, 'dataTransfer', {
      getData: (mime: string): string => (mime === TREE_NODE_MIME ? JSON.stringify(IMG) : ''),
    });
    act(() => {
      inputEl().dispatchEvent(dropEv);
    });
    await flush();
    expect(thumbIn(container), '图片附件未能进入输入框').not.toBeNull();

    const editor = openExpand();
    const card = editor.parentElement!;
    const thumb = thumbIn(card);
    expect(thumb, '上浮卡片内未保留图片草稿缩略图').not.toBeNull();
    expect(card.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,SHOT');

    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(sendBtn).not.toBeNull();
    expect(sendBtn.disabled, '纯图片草稿下底栏发送按钮应可点').toBe(false);

    act(() => {
      thumb!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-testid="lightbox-hud"]'), '缩略图未打开灯箱').not.toBeNull();

    // 第一次 Esc 先关灯箱，原地上浮态保持不收起
    act(() => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await flush();
    expect(expandedHost(), 'Esc 关灯箱不应连带收起原地上浮输入框').not.toBeNull();

    // 灯箱离场卸载后，第二次 Esc 收起原地上浮态
    await act(async () => {
      await sleep(260);
    });
    act(() => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(expandedHost(), '无上层浮层时 Esc 应收起原地上浮态').toBeNull();

    const removeBtn = card.querySelector<HTMLButtonElement>('button[aria-label="移除"]');
    expect(removeBtn, '缩略图未带移除按钮').not.toBeNull();
    act(() => removeBtn!.click());
    await flush();
    expect(thumbIn(container), '删除后缩略图仍在').toBeNull();
  });

  it('原地上浮态内 Ctrl+V 粘贴图片：直入同一份附件草稿行', async () => {
    const editor = openExpand();
    const card = editor.parentElement!;
    const file = new File(['x'], 'clip.png', { type: 'image/png' });
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true });
    Reflect.set(pasteEv, 'clipboardData', {
      getData: () => '',
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
    });
    act(() => {
      editor.dispatchEvent(pasteEv);
    });
    await flush();

    expect(card.querySelector('[title="粘贴图片.png"]'), '粘贴的图片未进入附件').not.toBeNull();
  });
});
