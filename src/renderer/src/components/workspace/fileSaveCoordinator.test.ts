// @vitest-environment jsdom
/**
 * fileSaveCoordinator + filePreviewHelpers 回归测试：
 * 覆盖 P0 保存串行与草稿防抹除、关闭前磁盘冲突/二进制/截断/orphan 预检、
 * 删除会话墓碑防复活、捕获阶段 Ctrl+S 仲裁与外部改盘重读裁决。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../../store/chatStore';
import {
  computeContentSignature,
  disposeRightPanelSession,
  getOrCreateFilePreviewMemory,
  markSessionMemoryLive,
} from '../../store/rightPanelMemoryStore';
import {
  classifyReloadedDiskContent,
  evaluatePreviewSaveShortcut,
  resolveInitialFileMode,
  resolveLoadedFileMode,
} from './filePreviewHelpers';
import { enqueueFileSave, reconcileSnapshotAfterSave, safeWriteDraftForClose } from './fileSaveCoordinator';

const SID = 's-coord-1';
const ROOT = '/w';
const PATH_A = '/w/a.ts';

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubFs(over: Record<string, unknown> = {}): void {
  Object.assign(window, {
    cyberslots: {
      fsRead: vi.fn().mockResolvedValue({ path: PATH_A, text: 'v1', truncated: false, ext: 'ts' }),
      fsWrite: vi.fn().mockResolvedValue(undefined),
      fsExists: vi.fn().mockResolvedValue(true),
      ...over,
    },
  });
}

beforeEach(() => {
  markSessionMemoryLive(SID);
  useChatStore.setState({ filePreviewViews: {}, workspaceViews: {} });
  stubFs();
});

afterEach(() => {
  disposeRightPanelSession(SID, { tombstone: false });
  vi.restoreAllMocks();
});

describe('fileSaveCoordinator · 串行写盘、防覆盖冲突与墓碑防护', () => {
  it('同一路径连续保存严格串行执行，禁止乱序并发写盘', async () => {
    const order: string[] = [];
    const d1 = deferred<void>();
    const p1 = enqueueFileSave(SID, PATH_A, { root: ROOT, sessionId: SID }, async () => {
      order.push('start-1');
      await d1.promise;
      order.push('end-1');
    });
    const p2 = enqueueFileSave(SID, PATH_A, { root: ROOT, sessionId: SID }, async () => {
      order.push('start-2');
      order.push('end-2');
    });

    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(order).toEqual(['start-1']);
    } finally {
      d1.resolve(undefined);
    }
    await Promise.all([p1, p2]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });

  it('保存 D1 期间用户继续编辑产生 D2，reconcileSnapshotAfterSave 保留 D2 并推进 baseline', () => {
    useChatStore.getState().setFilePreviewView(SID, PATH_A, {
      mode: 'edit',
      draft: 'D2',
      baseline: 'D0',
    });

    const stillDirty = reconcileSnapshotAfterSave(SID, PATH_A, { root: ROOT, sessionId: SID }, 'D1', 'edit', false);
    expect(stillDirty).toBe(true);
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH_A]).toEqual({
      mode: 'edit',
      draft: 'D2',
      baseline: 'D1',
    });

    // 若草稿仍等于 savedDraft 则清脏
    const afterD2 = reconcileSnapshotAfterSave(SID, PATH_A, { root: ROOT, sessionId: SID }, 'D2', 'edit', false);
    expect(afterD2).toBe(false);
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH_A]).toEqual({ mode: 'edit' });
  });

  it('safeWriteDraftForClose：磁盘已被外部修改（基线不等且未确认冲突）时拒绝覆写', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    const fsRead = vi.fn().mockResolvedValue({ path: PATH_A, text: 'v2-from-ai', truncated: false, ext: 'ts' });
    stubFs({ fsRead, fsWrite });

    useChatStore.getState().setFilePreviewView(SID, PATH_A, {
      mode: 'edit',
      draft: 'v-user',
      baseline: 'v1',
    });

    const res = await safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false });
    expect(res).toEqual({ ok: false, reason: 'conflict' });
    expect(fsWrite).not.toHaveBeenCalled();
    // 脏草稿原样保留
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH_A]?.draft).toBe('v-user');
  });

  it('safeWriteDraftForClose：用户已明确「保留我的」确认过同一对冲突签名时允许写盘', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    const fsRead = vi.fn().mockResolvedValue({ path: PATH_A, text: 'v2-from-ai', truncated: false, ext: 'ts' });
    stubFs({ fsRead, fsWrite });

    useChatStore.getState().setFilePreviewView(SID, PATH_A, {
      mode: 'edit',
      draft: 'v-user',
      baseline: 'v1',
    });
    const mem = getOrCreateFilePreviewMemory(SID, PATH_A, { root: ROOT, sessionId: SID })!;
    mem.acknowledgedConflict = {
      baselineSig: computeContentSignature('v1') ?? '',
      draftSig: computeContentSignature('v-user') ?? '',
      diskSig: computeContentSignature('v2-from-ai') ?? '',
    };

    const res = await safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false });
    expect(res).toEqual({ ok: true, stillDirty: false });
    expect(fsWrite).toHaveBeenCalledWith(PATH_A, 'v-user', ROOT);
    expect(mem.acknowledgedConflict).toBeNull();
  });

  it('safeWriteDraftForClose：外部替换为二进制或扩为 >2MB 截断文件时阻断写入', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    stubFs({
      fsRead: vi.fn().mockResolvedValue({ path: PATH_A, text: 'abc\0def', truncated: false, ext: 'ts' }),
      fsWrite,
    });
    useChatStore.getState().setFilePreviewView(SID, PATH_A, { mode: 'edit', draft: 'v-user', baseline: 'v1' });
    expect(await safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false })).toEqual({
      ok: false,
      reason: 'conflict',
      message: 'binary',
    });

    stubFs({
      fsRead: vi.fn().mockResolvedValue({ path: PATH_A, text: 'v1', truncated: true, ext: 'ts' }),
      fsWrite,
    });
    expect(await safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false })).toEqual({
      ok: false,
      reason: 'conflict',
      message: 'truncated',
    });
    expect(fsWrite).not.toHaveBeenCalled();

    // 用户已明确对截断磁盘冲突点过「保留我的」三签名确认 → 允许写盘
    const mem = getOrCreateFilePreviewMemory(SID, PATH_A, { root: ROOT, sessionId: SID })!;
    mem.acknowledgedConflict = {
      baselineSig: computeContentSignature('v1') ?? '',
      draftSig: computeContentSignature('v-user') ?? '',
      diskSig: computeContentSignature('v1') ?? '',
    };
    expect(await safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false })).toEqual({
      ok: true,
      stillDirty: false,
    });
    expect(fsWrite).toHaveBeenCalledWith(PATH_A, 'v-user', ROOT);
  });

  it('safeWriteDraftForClose：orphan 文件（磁盘已删）允许重建；读盘权限错误阻断写入', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    stubFs({
      fsRead: vi.fn().mockRejectedValue(new Error('ENOENT')),
      fsExists: vi.fn().mockResolvedValue(false),
      fsWrite,
    });
    useChatStore.getState().setFilePreviewView(SID, PATH_A, { mode: 'edit', draft: 'rebuild', baseline: 'v1' });
    expect(await safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false })).toEqual({
      ok: true,
      stillDirty: false,
    });
    expect(fsWrite).toHaveBeenCalledTimes(1);

    // 文件仍存在但读盘报错（EACCES）→ 不得写盘
    const fsWrite2 = vi.fn().mockResolvedValue(undefined);
    stubFs({
      fsRead: vi.fn().mockRejectedValue(new Error('EACCES')),
      fsExists: vi.fn().mockResolvedValue(true),
      fsWrite: fsWrite2,
    });
    useChatStore.getState().setFilePreviewView(SID, PATH_A, { mode: 'edit', draft: 'v2', baseline: 'v1' });
    const permRes = await safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false });
    expect(permRes.ok).toBe(false);
    if (!permRes.ok) expect(permRes.reason).toBe('error');
    expect(fsWrite2).not.toHaveBeenCalled();
  });

  it('会话被删除打墓碑后：中止写盘且绝不复活 filePreviewViews / workspaceViews', async () => {
    const readDef = deferred<{ path: string; text: string; truncated: boolean; ext: string }>();
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    stubFs({ fsRead: vi.fn(() => readDef.promise), fsWrite });

    useChatStore.getState().setFilePreviewView(SID, PATH_A, { mode: 'edit', draft: 'v2', baseline: 'v1' });
    const pending = safeWriteDraftForClose({ sessionId: SID, path: PATH_A, root: ROOT, readOnly: false });

    // 删除会话并清空 store + 打墓碑
    disposeRightPanelSession(SID, { tombstone: true });
    useChatStore.setState({ filePreviewViews: {}, workspaceViews: {} });

    readDef.resolve({ path: PATH_A, text: 'v1', truncated: false, ext: 'ts' });
    const outcome = await pending;
    expect(outcome).toEqual({ ok: false, reason: 'session-deleted' });
    expect(fsWrite).not.toHaveBeenCalled();

    // 直接调用 store setter 也不得复活已删会话
    useChatStore.getState().setFilePreviewView(SID, PATH_A, { mode: 'edit' });
    useChatStore.getState().setWorkspaceView(SID, { file: { path: PATH_A } });
    expect(useChatStore.getState().filePreviewViews[SID]).toBeUndefined();
    expect(useChatStore.getState().workspaceViews[SID]).toBeUndefined();
  });
});

describe('filePreviewHelpers · 模式收敛、改盘裁决与 Ctrl+S 仲裁', () => {
  it('fork 剥草稿残留的 source 模式：MD/HTML 收敛为 preview，非截断代码收敛为 edit', () => {
    expect(resolveInitialFileMode({ ext: 'md', readOnly: false, persistedMode: 'source' })).toBe('preview');
    expect(resolveInitialFileMode({ ext: 'html', readOnly: false, persistedMode: 'source' })).toBe('preview');
    expect(
      resolveLoadedFileMode({ nextMode: 'source', truncated: false, fullLoaded: false, readOnly: false, isCanPreview: false }),
    ).toBe('edit');
    expect(
      resolveLoadedFileMode({ nextMode: 'edit', truncated: true, fullLoaded: false, readOnly: false, isCanPreview: false }),
    ).toBe('source');
  });

  it('classifyReloadedDiskContent：首载空基线不假报冲突、二进制与 >2MB 截断均正确守卫', () => {
    expect(
      classifyReloadedDiskContent(
        { text: 'hello', truncated: false },
        { currentText: null, currentDraft: '', mode: 'edit' },
      ),
    ).toEqual({ kind: 'apply', downgradeToSource: false });

    expect(
      classifyReloadedDiskContent(
        { text: 'big...', truncated: true },
        { currentText: 'small', currentDraft: 'small', mode: 'edit' },
      ),
    ).toEqual({ kind: 'apply', downgradeToSource: true });

    expect(
      classifyReloadedDiskContent(
        { text: 'bin\0data', truncated: false },
        { currentText: 'a', currentDraft: 'a', mode: 'edit' },
      ),
    ).toEqual({ kind: 'binary-clean' });

    expect(
      classifyReloadedDiskContent(
        { text: 'bin\0data', truncated: false },
        { currentText: 'a', currentDraft: 'a-dirty', mode: 'edit' },
      ),
    ).toEqual({ kind: 'binary-dirty-error' });

    // 脏草稿遇到 >2MB 截断磁盘读取：即便前 2MB 前缀恰好等于本地基线或草稿，也必须判冲突
    expect(
      classifyReloadedDiskContent(
        { text: 'a', truncated: true },
        { currentText: 'a', currentDraft: 'a-dirty', mode: 'edit' },
      ),
    ).toEqual({ kind: 'dirty-conflict' });
    expect(
      classifyReloadedDiskContent(
        { text: 'a-dirty', truncated: true },
        { currentText: 'a', currentDraft: 'a-dirty', mode: 'edit' },
      ),
    ).toEqual({ kind: 'dirty-conflict' });
  });

  it('evaluatePreviewSaveShortcut：预览区/标签栏拦截不误建 Sidechat，主 Composer 正常放行', () => {
    const pane = document.createElement('aside');
    pane.setAttribute('data-workspace-pane', 'preview');
    const tabBtn = document.createElement('button');
    const previewContainer = document.createElement('div');
    pane.append(tabBtn, previewContainer);
    const composer = document.createElement('textarea');
    document.body.append(pane, composer);

    const makeKey = (target: EventTarget): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'target', { value: target });
      return ev;
    };

    // 焦点在标签按钮 + 脏态 → save
    expect(
      evaluatePreviewSaveShortcut(makeKey(tabBtn), {
        isMac: false, overlayOpen: false, container: previewContainer, readOnly: false, dirty: true,
      }),
    ).toBe('save');

    // 焦点在标签按钮 + 干净态 → consume-only（防止 ChatView 误建 Sidechat）
    expect(
      evaluatePreviewSaveShortcut(makeKey(tabBtn), {
        isMac: false, overlayOpen: false, container: previewContainer, readOnly: false, dirty: false,
      }),
    ).toBe('consume-only');

    // 焦点在 document.body + 脏态 → save；干净态 → ignore（放行给 ChatView）
    expect(
      evaluatePreviewSaveShortcut(makeKey(document.body), {
        isMac: false, overlayOpen: false, container: previewContainer, readOnly: false, dirty: true,
      }),
    ).toBe('save');
    expect(
      evaluatePreviewSaveShortcut(makeKey(document.body), {
        isMac: false, overlayOpen: false, container: previewContainer, readOnly: false, dirty: false,
      }),
    ).toBe('ignore');

    // 焦点在主 Composer textarea → 放行
    expect(
      evaluatePreviewSaveShortcut(makeKey(composer), {
        isMac: false, overlayOpen: false, container: previewContainer, readOnly: false, dirty: true,
      }),
    ).toBe('ignore');

    pane.remove();
    composer.remove();
  });
});
