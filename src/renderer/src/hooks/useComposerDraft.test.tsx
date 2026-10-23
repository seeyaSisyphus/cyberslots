// @vitest-environment jsdom
/**
 * useComposerDraft 草稿层回归（评审缺口补齐）：
 *  - 初始 text / attachments 按会话从 store 读取；
 *  - 卸载时把未发送内容写回 drafts / draftAttachments；会话已删除则不写回；
 *  - imagesOnly 过滤非图片附件；
 *  - restoreAttachmentPaths 对已有附件去重，并异步回填图片预览。
 *
 * 只挂载 hook 探针，不依赖 Composer/SideChatPanel 的整树渲染；preload 桥只 mock
 * `attachmentDataUrl`（jsdom 无真实桥）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore, type DraftAttachment } from '../store/chatStore';
import {
  useComposerDraft,
  type ComposerDraftState,
  type UseComposerDraftOptions,
} from './useComposerDraft';

const SID = 's-composer-draft';
const IMG_A = 'C:\\ws\\a.png';
const IMG_B = 'C:\\ws\\b.jpg';
const TXT = 'C:\\ws\\notes.txt';
const PREVIEW = 'data:image/png;base64,PREVIEW';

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

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let api: ComposerDraftState | null = null;
let attachmentDataUrl: (path: string) => Promise<string | null>;

function Probe({ sessionId, options }: { sessionId: string; options?: UseComposerDraftOptions }): JSX.Element {
  api = useComposerDraft(sessionId, options);
  return <span />;
}

function mount(sessionId = SID, options?: UseComposerDraftOptions): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Probe sessionId={sessionId} options={options} />);
  });
}

function unmount(): void {
  if (!root) return;
  const r = root;
  root = null;
  act(() => r.unmount());
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  document.body.innerHTML = '';
  attachmentDataUrl = vi.fn(async (_path: string) => PREVIEW);
  (window as unknown as { cyberslots: unknown }).cyberslots = { attachmentDataUrl };

  useChatStore.setState({
    sessions: [session(SID)],
    activeSessionId: SID,
    drafts: {},
    draftAttachments: {},
    draftSegments: {},
  } as never);
});

afterEach(() => {
  unmount();
  container?.remove();
  container = null;
  api = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('useComposerDraft', () => {
  it('初始 text / attachments 按会话从 store 读取', () => {
    const stored: DraftAttachment[] = [
      { path: IMG_A, name: 'a.png', isImage: true },
      { path: TXT, name: 'notes.txt', isImage: false },
    ];
    useChatStore.setState({
      drafts: { [SID]: '从 store 恢复的正文' },
      draftAttachments: { [SID]: stored },
    } as never);

    mount();

    expect(api!.text).toBe('从 store 恢复的正文');
    expect(api!.textRef.current).toBe('从 store 恢复的正文');
    expect(api!.attachments).toEqual(stored);
    expect(api!.attachmentsRef.current).toEqual(stored);
  });

  it('imagesOnly 挂载时过滤非图片附件', () => {
    useChatStore.setState({
      drafts: { [SID]: '' },
      draftAttachments: {
        [SID]: [
          { path: IMG_A, name: 'a.png', isImage: true },
          { path: TXT, name: 'notes.txt', isImage: false },
        ],
      },
    } as never);

    mount(SID, { imagesOnly: true });

    expect(api!.attachments.map((a) => a.path)).toEqual([IMG_A]);
  });

  it('restoreAttachmentPaths 去重并异步回填图片预览，imagesOnly 下丢弃非图片', async () => {
    useChatStore.setState({
      drafts: { [SID]: '' },
      draftAttachments: {
        [SID]: [{ path: IMG_A, name: 'a.png', isImage: true, preview: 'blob:existing' }],
      },
    } as never);
    mount(SID, { imagesOnly: true });

    act(() => {
      api!.restoreAttachmentPaths([IMG_A, IMG_B, TXT]);
    });
    // 非图片被过滤；已有 IMG_A 不重复；新图片按路径追加。
    expect(api!.attachments.map((a) => a.path)).toEqual([IMG_A, IMG_B]);
    // 已有预览不被读盘结果覆盖。
    expect(api!.attachments.find((a) => a.path === IMG_A)!.preview).toBe('blob:existing');

    await flush();
    expect(api!.attachments.find((a) => a.path === IMG_B)!.preview).toBe(PREVIEW);
    // 读盘结果只补缺预览的附件，不覆盖已有预览。
    expect(api!.attachments.find((a) => a.path === IMG_A)!.preview).toBe('blob:existing');
    expect(attachmentDataUrl).toHaveBeenCalledWith(IMG_B);
    expect(attachmentDataUrl).not.toHaveBeenCalledWith(TXT);

    // 再次回填与已有附件重叠的路径：只去重、不重复进附件行。
    act(() => {
      api!.restoreAttachmentPaths([IMG_B, IMG_A]);
    });
    await flush();
    expect(api!.attachments.map((a) => a.path)).toEqual([IMG_A, IMG_B]);
  });

  it('卸载时把草稿与附件写回 store（会话仍存在）', () => {
    mount();
    const nextAttachments: DraftAttachment[] = [
      { path: IMG_A, name: 'a.png', isImage: true },
      { path: TXT, name: 'notes.txt', isImage: false },
    ];
    act(() => {
      api!.setText('未发送正文');
      api!.setAttachments(nextAttachments);
    });

    unmount();

    expect(useChatStore.getState().drafts[SID]).toBe('未发送正文');
    expect(useChatStore.getState().draftAttachments[SID]).toEqual(nextAttachments);
  });

  it('同一实例切到另一个会话：先存旧草稿，再载入新会话草稿（SideChat 多分支 Tab 防串稿）', () => {
    const SID_B = 's-composer-draft-b';
    useChatStore.setState({
      sessions: [session(SID), session(SID_B)],
      drafts: { [SID]: 'A 原草稿', [SID_B]: 'B 原草稿' },
      draftAttachments: {
        [SID]: [{ path: IMG_A, name: 'a.png', isImage: true }],
        [SID_B]: [{ path: IMG_B, name: 'b.jpg', isImage: true }],
      },
    } as never);
    mount(SID);
    act(() => api!.setText('A 未发送正文'));
    act(() => {
      root!.render(<Probe sessionId={SID_B} />);
    });

    // 旧会话的未发送内容按旧 id 落回 store，新会话加载自己的草稿/附件。
    expect(useChatStore.getState().drafts[SID]).toBe('A 未发送正文');
    expect(api!.text).toBe('B 原草稿');
    expect(api!.attachments.map((a) => a.path)).toEqual([IMG_B]);
  });

  it('无 key 切会话：restoreInitialPreviews 会为新会话缺预览图片回填', async () => {
    const SID_B = 's-composer-draft-b2';
    useChatStore.setState({
      sessions: [session(SID), session(SID_B)],
      drafts: { [SID]: '', [SID_B]: '' },
      draftAttachments: {
        [SID]: [],
        [SID_B]: [{ path: IMG_B, name: 'b.jpg', isImage: true }],
      },
    } as never);
    mount(SID, { imagesOnly: true, restoreInitialPreviews: true });
    act(() => {
      root!.render(<Probe sessionId={SID_B} options={{ imagesOnly: true, restoreInitialPreviews: true }} />);
    });
    await flush();
    expect(attachmentDataUrl).toHaveBeenCalledWith(IMG_B);
    expect(api!.attachments.find((a) => a.path === IMG_B)!.preview).toBe(PREVIEW);
  });

  it('会话已删除时卸载不回写草稿', () => {
    const oldAttachment: DraftAttachment = {
      path: IMG_A,
      name: 'a.png',
      isImage: true,
      preview: 'blob:old',
    };
    useChatStore.setState({
      sessions: [session(SID)],
      drafts: { [SID]: '旧草稿' },
      draftAttachments: { [SID]: [oldAttachment] },
    } as never);
    mount();
    act(() => {
      api!.setText('新草稿');
      api!.setAttachments([{ path: IMG_B, name: 'b.jpg', isImage: true }]);
    });
    act(() => {
      useChatStore.setState((s) => ({ sessions: s.sessions.filter((m) => m.id !== SID) }));
    });

    unmount();

    expect(useChatStore.getState().drafts[SID]).toBe('旧草稿');
    expect(useChatStore.getState().draftAttachments[SID]).toEqual([oldAttachment]);
  });
});
