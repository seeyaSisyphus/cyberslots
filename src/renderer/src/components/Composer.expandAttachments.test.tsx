// @vitest-environment jsdom
/**
 * 桌面「展开为大输入框」（`ExpandDialog`）里的图片草稿 —— 长文编辑期间附件必须
 * 就地可见、可删、可点开灯箱，并且**纯图片（无文本）能直接发**。
 *
 * 此前弹窗只渲染 textarea：附件留在背后的主输入卡里，长文模式下图「消失」，
 * 发送按钮还按 `!value.trim()` 把纯图片卡死。本用例钉住这两条用户可见契约。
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

/** 真实入口：FileTree 内部拖拽 → 工作区图片进附件（无 File 对象，缩略图走读盘回填）。 */
function dropImage(): void {
  const ev = new Event('drop', { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
  ev.dataTransfer = {
    getData: (mime: string): string => (mime === TREE_NODE_MIME ? JSON.stringify(IMG) : ''),
  };
  act(() => {
    inputEl().dispatchEvent(ev);
  });
}

/** 点 + 菜单里的「展开为大输入框」，返回弹窗里的 textarea。 */
function openExpand(): HTMLTextAreaElement {
  const plus = Array.from(container.querySelectorAll('button')).find((b) =>
    b.querySelector('svg.lucide-plus'),
  )!;
  act(() => plus.click());
  const item = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('展开为大输入框'),
  )!;
  act(() => item.click());
  const ta = document.querySelector<HTMLTextAreaElement>('textarea')!;
  expect(ta, '长文输入框未渲染').not.toBeNull();
  return ta;
}

/** 弹窗里的编辑区卡片（缩略图行挂在它内部顶端）。 */
const editorCard = (ta: HTMLTextAreaElement): HTMLElement => ta.parentElement!;

/** 缩略图存在与否 = 图片附件是否还在（ImageThumb 用 name 作 title）。 */
const thumbIn = (scope: ParentNode): Element | null => scope.querySelector('[title="shot.png"]');

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  document.body.innerHTML = '';
  // jsdom 无 preload 桥：整块替身挂到 window（只写不读，无形状断言诉求）。
  const bridge = window as unknown as { cyberslots: unknown };
  bridge.cyberslots = new Proxy(
    {
      sessionChangesList: vi.fn(async () => []),
      // 拖入的工作区图片靠读盘回填缩略图；给个确定性的 data URL 让断言看得见。
      attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,SHOT'),
      // 剪贴板图片（无路径）落临时文件后进附件 —— 给个确定性路径。
      attachmentSaveTemp: vi.fn(async () => 'C:\\tmp\\clip.png'),
    },
    {
      get: (target, key) =>
        key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
    },
  );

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
});

describe('Composer 长文弹窗内的图片草稿', () => {
  it('弹窗就地呈现缩略图；删除即同步出列；无文本的纯图片可发送', async () => {
    dropImage();
    await flush();
    expect(thumbIn(container), '图片附件未能进入输入框（拖拽入口变了？）').not.toBeNull();

    const ta = openExpand();
    const card = editorCard(ta);
    const thumb = thumbIn(card);
    // 回归点 ①：附件此前只画在主输入卡里，弹窗内看不见。
    expect(thumb, '长文弹窗内未渲染图片草稿缩略图').not.toBeNull();
    expect(card.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,SHOT');

    // 回归点 ②：纯图片（无文本）此前被 `disabled={!value.trim()}` 卡死。
    const sendBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '发送',
    ) as HTMLButtonElement;
    expect(sendBtn.disabled, '纯图片草稿下发送按钮应可点').toBe(false);

    // 点缩略图 → 灯箱（弹窗之上：灯箱 z-50 / 弹窗 z-40，同挂会话列底座）
    act(() => {
      thumb!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-testid="lightbox-hud"]'), '缩略图未打开灯箱').not.toBeNull();
    // Esc 关灯箱后长文弹窗仍在（两层互不吞噬；灯箱离场动画期内断言只看弹窗存活）
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(document.querySelector<HTMLTextAreaElement>('textarea')).toBe(ta);

    // 弹窗内删除：同一份草稿 state，两处一起消失
    const removeBtn = card.querySelector<HTMLButtonElement>('button[aria-label="移除"]');
    expect(removeBtn, '缩略图未带移除按钮').not.toBeNull();
    act(() => removeBtn!.click());
    await flush();
    expect(thumbIn(card), '弹窗内删除后缩略图仍在').toBeNull();
    expect(thumbIn(container), '主输入卡未同步删除').toBeNull();
  });

  it('弹窗内 Ctrl+V 粘贴图片：落成附件并就地出现在草稿行', async () => {
    const ta = openExpand();
    const card = editorCard(ta);
    const file = new File(['x'], 'clip.png', { type: 'image/png' });
    const ev = new Event('paste', { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    ev.clipboardData = { items: [{ type: 'image/png', getAsFile: () => file }] };
    act(() => {
      ta.dispatchEvent(ev);
    });
    await flush();

    // 回归点：弹窗此前没接粘贴通道，Ctrl+V 的图既不落附件也不落正文。
    expect(card.querySelector('[title="粘贴图片.png"]'), '粘贴的图片未进入附件').not.toBeNull();
  });
});
