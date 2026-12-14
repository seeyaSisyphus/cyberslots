// @vitest-environment jsdom
/**
 * F2 & F7 回归测试：
 *  1) F2: `FilePreview` 在保存中（`saving=true`）禁点二次保存防并发 `fsWrite`；
 *     用户在 `fsWrite` 或全量读盘（`enterEdit`）在途期间切换文件（包括 A→B 与 A→B→A），
 *     旧回调不得覆盖新文件实例的状态（`text`/`mode`/`saving`/`error`）；
 *  2) F7: `WorkspacePanel` 对 `<FilePreview>` 按 `${sessionId}:${openFile.path}` 设 key，
 *     切会话/文件强制重新挂载。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../../store/chatStore';
import {
  disposeRightPanelSession,
  markSessionMemoryLive,
  peekFilePreviewMemory,
  resetAllRightPanelMemoryForTest,
} from '../../store/rightPanelMemoryStore';
import FilePreview from './FilePreview';

const SID_A = 's-fp-a';
const SID_B = 's-fp-b';
const PATH_A = '/w/a.ts';
const PATH_B = '/w/b.ts';
const ROOT = '/w';

const roots: Root[] = [];

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubCyberslots(over: Record<string, unknown> = {}): void {
  Object.assign(window, {
    cyberslots: {
      fsRead: vi.fn().mockResolvedValue({ path: PATH_A, text: 'init-a', truncated: false, ext: 'ts' }),
      fsWrite: vi.fn().mockResolvedValue(undefined),
      gitBaseContent: vi.fn().mockResolvedValue({ base: null, status: '' }),
      attachmentDataUrl: vi.fn().mockResolvedValue(null),
      fsExists: vi.fn().mockResolvedValue(true),
      openIn: vi.fn(),
      openersDetect: vi.fn().mockResolvedValue({}),
      ...over,
    },
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  resetAllRightPanelMemoryForTest();
  useChatStore.setState({ filePreviewViews: {}, fsEvents: {}, workspaceViews: {} });
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    await act(async () => {
      root?.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('FilePreview F2 & F7 · 并发保存锁、切文件防串台与 WorkspacePanel key', () => {
  it('WorkspacePanel 按 sessionId:path 为 FilePreview 赋 key，切会话/路径必定重挂', () => {
    const panelSrc = readFileSync(join(__dirname, 'WorkspacePanel.tsx'), 'utf8');
    expect(panelSrc).toMatch(/<FilePreview\b[^>]*key=\{`\$\{sessionId\}:\$\{openFile\.path\}`\}/);
  });

  it('F2 saving 锁禁止双击并发 fsWrite，且 A→B→A 在途 save 不污染重返后的 A 实例', async () => {
    const writeDef = deferred<void>();
    const fsWrite = vi.fn(() => writeDef.promise);
    const fsRead = vi.fn().mockImplementation((p: string) =>
      Promise.resolve({ path: p, text: p === PATH_A ? 'disk-a' : 'disk-b', truncated: false, ext: 'ts' }),
    );
    stubCyberslots({ fsRead, fsWrite });

    // 预置脏草稿让 FilePreview 直接处于 edit 且可保存
    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'edited-a',
      baseline: 'disk-a',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    const saveBtn = container.querySelector<HTMLButtonElement>('button[data-action="save"]');
    expect(saveBtn).toBeTruthy();
    expect(saveBtn?.querySelector('svg.lucide-save')).toBeTruthy();
    expect(saveBtn?.disabled).toBe(false);

    // 触发首次保存（写入处于 pending）
    await act(async () => {
      saveBtn!.click();
    });
    expect(fsWrite).toHaveBeenCalledTimes(1);

    // 保存途中按钮锁定：再次点击不得再发 fsWrite
    expect(saveBtn?.disabled).toBe(true);
    await act(async () => {
      saveBtn?.click();
    });
    expect(fsWrite).toHaveBeenCalledTimes(1);

    // 未落盘前从 A 切到 B 再切回 A（递增 fileInstanceSeqRef）
    await act(async () => {
      root.render(<FilePreview path={PATH_B} root={ROOT} sessionId={SID_B} onClose={() => undefined} />);
    });
    await flush();
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 切回 A 时持久化草稿尚未落盘，应处于可编辑态而非沿用旧实例 saving=true 锁死
    const returnedSaveBtn = container.querySelector<HTMLButtonElement>('button[data-action="save"]');
    expect(container.querySelector('[data-file-mode="edit"]')).toBeTruthy();
    expect(returnedSaveBtn?.disabled).toBe(false);

    // 旧实例 A 的 fsWrite 终于 resolve：不得把当前新实例 A 踢出编辑态或覆盖状态
    writeDef.resolve(undefined);
    await flush();
    expect(container.querySelector('[data-file-mode="edit"]')).toBeTruthy();
    expect(container.querySelector('button[data-action="edit"]')).toBeNull();
  });

  it('F2 enterEdit 全量读盘在途切到 B 再切回 A 时，旧全量回包不得切入编辑态', async () => {
    const fullDef = deferred<{ path: string; text: string; truncated: boolean; ext: string }>();
    let readCount = 0;
    const fsRead = vi.fn().mockImplementation((p: string, full?: boolean) => {
      if (p === PATH_A && full) {
        readCount += 1;
        if (readCount === 1) return fullDef.promise;
      }
      return Promise.resolve({
        path: p,
        text: p === PATH_A ? 'preview-a' : 'preview-b',
        truncated: p === PATH_A && !full,
        ext: 'ts',
      });
    });
    stubCyberslots({ fsRead });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    const editBtn = container.querySelector('button[data-action="edit"]') as HTMLButtonElement | null;
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn!.click();
    });

    // 全量读取在途期间 A → B → A 切换
    await act(async () => {
      root.render(<FilePreview path={PATH_B} root={ROOT} sessionId={SID_B} onClose={() => undefined} />);
    });
    await flush();
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 迟到的旧 A fullRead 返回：不得把当前只读预览切换成 edit 态，也不得覆盖预览正文
    fullDef.resolve({ path: PATH_A, text: 'stale-full-a', truncated: false, ext: 'ts' });
    await flush();
    expect(container.querySelector('button[data-action="edit"]')).toBeTruthy();
    expect(container.querySelector('svg.lucide-wrap-text')).toBeNull();
    expect(container.textContent).not.toContain('stale-full-a');
  });

  it('P0-1：保存 D1 在途继续改写草稿 D2 并切走后，D1 回包绝不抹除 D2 且将 baseline 推进到 D1', async () => {
    const writeDef = deferred<void>();
    const fsWrite = vi.fn(() => writeDef.promise);
    const fsRead = vi.fn().mockResolvedValue({ path: PATH_A, text: 'D0', truncated: false, ext: 'ts' });
    stubCyberslots({ fsRead, fsWrite });

    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'D1',
      baseline: 'D0',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 发起 D1 保存（挂起）
    const saveBtn = container.querySelector<HTMLButtonElement>('button[data-action="save"]')!;
    await act(async () => saveBtn.click());
    expect(fsWrite).toHaveBeenCalledWith(PATH_A, 'D1', ROOT);

    // 模拟在途期间用户继续编辑产生 D2 并切走卸载
    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'D2',
      baseline: 'D0',
    });
    await act(async () => {
      root.render(<FilePreview path={PATH_B} root={ROOT} sessionId={SID_B} onClose={() => undefined} />);
    });
    await flush();

    // 旧 D1 落盘回包：必须保留 D2 草稿并把 baseline 推进到 D1
    writeDef.resolve(undefined);
    await flush();
    expect(useChatStore.getState().filePreviewViews[SID_A]?.[PATH_A]).toEqual({
      mode: 'edit',
      draft: 'D2',
      baseline: 'D1',
    });
  });

  it('P0-3：首次 fsRead 权限/占用失败时禁止挂载空白编辑器，且 Ctrl+S 不得空白覆写原文件', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    const fsRead = vi.fn().mockRejectedValue(new Error('EACCES: permission denied'));
    stubCyberslots({ fsRead, fsWrite, fsExists: vi.fn().mockResolvedValue(true) });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    expect(container.querySelector('[data-file-load-error]')).toBeTruthy();
    expect(container.querySelector('.cm-editor')).toBeNull();

    await act(async () => {
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await flush();
    expect(fsWrite).not.toHaveBeenCalled();
  });

  it('P0-1 Ctrl+S 仲裁：Markdown 实时预览脏草稿态捕获阶段拦截保存并阻断冒泡监听，主 Composer 正常放行', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    const mdPath = '/w/README.md';
    const fsRead = vi.fn().mockResolvedValue({ path: mdPath, text: '# old', truncated: false, ext: 'md' });
    stubCyberslots({ fsRead, fsWrite, platform: 'linux' });

    useChatStore.getState().setFilePreviewView(SID_A, mdPath, {
      mode: 'preview',
      draft: '# edited',
      baseline: '# old',
    });

    // 模拟 ChatView 在冒泡阶段挂的 Ctrl+S 新建 Sidechat 监听器（比 FilePreview 更早挂载）
    const chatViewSidechatSpy = vi.fn();
    const onChatViewKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey && e.key.toLowerCase() === 's') chatViewSidechatSpy();
    };
    window.addEventListener('keydown', onChatViewKey);

    try {
      const pane = document.createElement('aside');
      pane.setAttribute('data-workspace-pane', 'preview');
      const composer = document.createElement('textarea');
      document.body.append(pane, composer);
      const root = createRoot(pane);
      roots.push(root);

      await act(async () => {
        root.render(<FilePreview path={mdPath} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
      });
      await flush();

      // 焦点在预览容器内按 Ctrl+S → 保存成功，且绝不触发 ChatView 新建 Sidechat
      const previewEl = pane.querySelector<HTMLElement>('[data-file-preview-ready]')!;
      await act(async () => {
        previewEl.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await flush();
      expect(fsWrite).toHaveBeenCalledWith(mdPath, '# edited', ROOT);
      expect(chatViewSidechatSpy).not.toHaveBeenCalled();

      // 焦点在外部 textarea（主 Composer）按 Ctrl+S → 正常放行给冒泡监听
      await act(async () => {
        composer.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(chatViewSidechatSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', onChatViewKey);
    }
  });

  it('P1-7：首载 fsRead 未完成前收到 reloadKey 变化不得弹出虚假冲突横幅', async () => {
    const firstRead = deferred<{ path: string; text: string; truncated: boolean; ext: string }>();
    let call = 0;
    const fsRead = vi.fn().mockImplementation(() => {
      call += 1;
      if (call === 1) return firstRead.promise;
      return Promise.resolve({ path: PATH_A, text: 'disk-v1', truncated: false, ext: 'ts' });
    });
    stubCyberslots({ fsRead });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="k1" onClose={() => undefined} />);
    });
    // 首载仍 pending 时变更 reloadKey 触发 reloadFromDisk
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="k2" onClose={() => undefined} />);
    });
    await flush();

    expect(container.textContent).not.toContain('与你未保存的编辑冲突');
    firstRead.resolve({ path: PATH_A, text: 'disk-v1', truncated: false, ext: 'ts' });
    await flush();
  });

  it('P1-1：fsWrite 在途期间切 B 回 A 并产生新编辑 v2 后，旧 fsWrite(v1) 落地仅推进 baseline，严禁覆盖新草稿 v2', async () => {
    const writeDef = deferred<void>();
    const fsWrite = vi.fn(() => writeDef.promise);
    const fsRead = vi.fn().mockImplementation((p: string) =>
      Promise.resolve({ path: p, text: p === PATH_A ? 'v0' : 'disk-b', truncated: false, ext: 'ts' }),
    );
    stubCyberslots({ fsRead, fsWrite });

    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'v1',
      baseline: 'v0',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    const saveBtn = container.querySelector<HTMLButtonElement>('button[data-action="save"]')!;
    await act(async () => {
      saveBtn.click();
    });
    expect(fsWrite).toHaveBeenCalledWith(PATH_A, 'v1', ROOT);

    // 切到 B 再切回 A
    await act(async () => {
      root.render(<FilePreview path={PATH_B} root={ROOT} sessionId={SID_B} onClose={() => undefined} />);
    });
    await flush();
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 返回 A 后在旧保存完成前继续写出更新的草稿 v2
    await act(async () => {
      useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
        mode: 'edit',
        draft: 'v2',
        baseline: 'v0',
      });
    });

    // 旧 fsWrite('v1') 终于返回：不得擦除 'v2'，且 baseline 推进到 'v1'
    writeDef.resolve(undefined);
    await flush();

    const snapAfter = useChatStore.getState().filePreviewViews[SID_A]?.[PATH_A];
    expect(snapAfter?.draft).toBe('v2');
    expect(snapAfter?.baseline).toBe('v1');
  });

  it('Round-2 P0-1：跨挂载 A→B→A 异步落盘通过 subscribeFileSaved 同步推进存活实例基线，绝不把自保存误判 AI 冲突', async () => {
    const writeDef = deferred<void>();
    const fsWrite = vi.fn(() => writeDef.promise);
    let diskText = 'v0';
    let fileChangedCb: ((paths: string[]) => void) | null = null;
    const fsRead = vi.fn().mockImplementation((p: string) =>
      Promise.resolve({ path: p, text: p === PATH_A ? diskText : 'disk-b', truncated: false, ext: 'ts' }),
    );
    stubCyberslots({
      fsRead,
      fsWrite,
      onFsFileChanged: vi.fn((cb: (paths: string[]) => void) => {
        fileChangedCb = cb;
        return () => { fileChangedCb = null; };
      }),
    });

    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'v1',
      baseline: 'v0',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview key={`${SID_A}:${PATH_A}`} path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 触发保存 v1（挂起）
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    expect(fsWrite).toHaveBeenCalledWith(PATH_A, 'v1', ROOT);

    // 切 B 卸载旧实例 #1，再切回 A 挂载全新实例 #2（从 store 恢复 v0/v1）
    await act(async () => {
      root.render(<FilePreview key={`${SID_B}:${PATH_B}`} path={PATH_B} root={ROOT} sessionId={SID_B} onClose={() => undefined} />);
    });
    await flush();
    await act(async () => {
      root.render(<FilePreview key={`${SID_A}:${PATH_A}`} path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 旧实例 #1 的 fsWrite('v1') 落地，磁盘变为 v1，并触发 fs:file-changed 推送
    diskText = 'v1';
    writeDef.resolve(undefined);
    await flush();
    await act(async () => {
      fileChangedCb?.([PATH_A]);
    });
    await flush();

    // 新实例 #2 已同步基线至 v1：保存按钮变干净置灰，绝不误弹 AI 冲突横幅
    expect(container.textContent).not.toContain('与你未保存的编辑冲突');
    expect(container.querySelector<HTMLButtonElement>('button[data-action="save"]')?.disabled).toBe(true);
  });

  it('Round-2 Kimi P0-1：外部扩为 >2MB 截断文件产生冲突后点「加载 AI 版本」，自动降级回只读源码且禁止截断保存', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    let readTurn = 0;
    const fsRead = vi.fn().mockImplementation(() => {
      readTurn += 1;
      if (readTurn === 1) return Promise.resolve({ path: PATH_A, text: 'v0', truncated: false, ext: 'ts' });
      return Promise.resolve({ path: PATH_A, text: 'big-truncated-head', truncated: true, ext: 'ts' });
    });
    stubCyberslots({ fsRead, fsWrite });

    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'user-edit',
      baseline: 'v0',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="r1" onClose={() => undefined} />);
    });
    await flush();

    // 外部改为 >2MB 截断文件触发冲突
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="r2" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).toContain('加载 AI 版本');

    // 点击「加载 AI 版本」：应降级到只读源码态（不再停留 edit 态），并露出编辑按钮
    const loadAiBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('加载 AI 版本'))!;
    await act(async () => loadAiBtn.click());
    await flush();

    expect(container.querySelector('[data-file-mode="source"]')).toBeTruthy();
    expect(container.querySelector('button[data-action="edit"]')).toBeTruthy();
    await act(async () => {
      container.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(fsWrite).not.toHaveBeenCalled();
  });

  it('Round-2 Kimi P0-2：脏快照重挂载遇磁盘变二进制保留草稿可见并禁 Ctrl+S 覆写；全量读取返回二进制拒进编辑态', async () => {
    // 1. 脏快照重挂载遇到磁盘已被替换成含 NUL 二进制
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    stubCyberslots({
      fsRead: vi.fn().mockResolvedValue({ path: PATH_A, text: 'BIN\0DATA', truncated: false, ext: 'ts' }),
      fsWrite,
    });
    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'my-precious-draft',
      baseline: 'old-text',
    });

    const c1 = document.createElement('div');
    document.body.appendChild(c1);
    const r1 = createRoot(c1);
    roots.push(r1);

    await act(async () => {
      r1.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 错误条提示二进制、草稿编辑器未被抹成空白、保存按钮禁用且 Ctrl+S 不覆写磁盘
    expect(c1.textContent).toContain('二进制文件');
    expect(c1.querySelector('[data-file-mode="edit"]')).toBeTruthy();
    expect(c1.querySelector<HTMLButtonElement>('button[data-action="save"]')?.disabled).toBe(true);
    await act(async () => {
      c1.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await flush();
    expect(fsWrite).not.toHaveBeenCalled();

    // 2. 截断大文件点「编辑」拉全量返回二进制 → 拒绝进入编辑态并切二进制提示
    const fsReadFullBin = vi.fn().mockImplementation((_p: string, full?: boolean) =>
      Promise.resolve({
        path: PATH_B,
        text: full ? 'FULL\0BIN' : 'truncated-head',
        truncated: !full,
        ext: 'ts',
      }),
    );
    stubCyberslots({ fsRead: fsReadFullBin, fsWrite });

    const c2 = document.createElement('div');
    document.body.appendChild(c2);
    const r2 = createRoot(c2);
    roots.push(r2);

    await act(async () => {
      r2.render(<FilePreview path={PATH_B} root={ROOT} sessionId={SID_B} onClose={() => undefined} />);
    });
    await flush();

    const editBtn = c2.querySelector<HTMLButtonElement>('button[data-action="edit"]')!;
    expect(editBtn).toBeTruthy();
    await act(async () => editBtn.click());
    await flush();

    expect(c2.querySelector('[data-file-mode="source"]')).toBeTruthy();
    expect(c2.textContent).toContain('二进制文件');
    expect(c2.querySelector('.cm-editor')).toBeNull();
  });

  it('Round-2 P1-4：首载暂时性失败后经 reloadKey 自愈重读成功，清除错误条并恢复快照同步', async () => {
    let attempt = 0;
    const fsRead = vi.fn().mockImplementation(() => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error('EBUSY: temporarily locked'));
      return Promise.resolve({ path: PATH_A, text: 'recovered-text', truncated: false, ext: 'ts' });
    });
    stubCyberslots({ fsRead, fsExists: vi.fn().mockResolvedValue(true) });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="k1" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).toContain('EBUSY');
    expect(container.querySelector('[data-file-load-error]')).toBeTruthy();

    // 触发 reload 自愈
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="k2" onClose={() => undefined} />);
    });
    await flush();

    expect(container.textContent).not.toContain('EBUSY');
    expect(container.querySelector('[data-file-load-error]')).toBeNull();
    expect(useChatStore.getState().filePreviewViews[SID_A]?.[PATH_A]).toEqual({ mode: 'edit' });
  });

  it('Round-3 P0：大文件 reload(full=false) 与 enterEdit(full=true) 竞态由 readGenRef 严格互斥，滞后截断回包不得覆写正文', async () => {
    const staleReloadDef = deferred<{ path: string; text: string; truncated: boolean; ext: string }>();
    const fullEditDef = deferred<{ path: string; text: string; truncated: boolean; ext: string }>();
    let nonFullCalls = 0;
    const fsRead = vi.fn().mockImplementation((_p: string, full?: boolean) => {
      if (full) return fullEditDef.promise;
      nonFullCalls += 1;
      if (nonFullCalls === 1) {
        return Promise.resolve({ path: PATH_A, text: 'head-2mb', truncated: true, ext: 'ts' });
      }
      return staleReloadDef.promise;
    });
    stubCyberslots({ fsRead });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="k1" onClose={() => undefined} />);
    });
    await flush();
    expect(container.querySelector('[data-file-mode="source"]')).toBeTruthy();

    // 触发 reloadFromDisk(full=false) 挂起，随后用户点击铅笔 enterEdit(full=true) 并先返回完整 3MB 正文
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="k2" onClose={() => undefined} />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-action="edit"]')!.click();
    });
    fullEditDef.resolve({ path: PATH_A, text: 'full-3mb-complete', truncated: false, ext: 'ts' });
    await flush();
    expect(container.querySelector('[data-file-mode="edit"]')).toBeTruthy();

    // 滞后的截断 reload 返回：必须被 readGenRef 拦截，不得覆盖为截断正文或弹出过大横幅
    staleReloadDef.resolve({ path: PATH_A, text: 'stale-2mb-head', truncated: true, ext: 'ts' });
    await flush();
    expect(container.querySelector('[data-file-mode="edit"]')).toBeTruthy();
    expect(container.textContent).not.toContain('仅预览前 2MB');
  });

  it('Round-3 P1-1：小文件脏快照重挂载遇磁盘扩为 >2MB 截断文件，点「保留我的」后仍可正常保存不死锁', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    const fsRead = vi.fn().mockResolvedValue({
      path: PATH_A,
      text: 'huge-disk-2mb-head',
      truncated: true,
      ext: 'ts',
    });
    stubCyberslots({ fsRead, fsWrite });

    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'my-complete-small-draft',
      baseline: 'v0',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} onClose={() => undefined} />);
    });
    await flush();

    // 冲突横幅出现，点击「保留我的」
    const keepBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('保留我的'))!;
    expect(keepBtn).toBeTruthy();
    await act(async () => keepBtn.click());
    await flush();

    // 完整本地草稿未被错误标为 truncated，保存按钮保持可用且可写盘
    const saveBtn = container.querySelector<HTMLButtonElement>('button[data-action="save"]')!;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => saveBtn.click());
    await flush();
    expect(fsWrite).toHaveBeenCalledWith(PATH_A, 'my-complete-small-draft', ROOT);
  });

  it('Round-3 P1-2 & P2：保存成功递增 readGenRef 拦截滞后旧读盘回退；冲突撤销清冲突条；二进制恢复文本自愈', async () => {
    const staleReloadDef = deferred<{ path: string; text: string; truncated: boolean; ext: string }>();
    let readCall = 0;
    const fsRead = vi.fn().mockImplementation(() => {
      readCall += 1;
      if (readCall === 1) return Promise.resolve({ path: PATH_A, text: 'v0', truncated: false, ext: 'ts' });
      if (readCall === 2) return staleReloadDef.promise;
      if (readCall === 3) return Promise.resolve({ path: PATH_A, text: 'BIN\0DATA', truncated: false, ext: 'ts' });
      return Promise.resolve({ path: PATH_A, text: 'v1', truncated: false, ext: 'ts' });
    });
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    stubCyberslots({ fsRead, fsWrite });

    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'v1',
      baseline: 'v0',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="r1" onClose={() => undefined} />);
    });
    await flush();

    // 1. reload('v0') 挂起期间用户按保存写出 'v1'
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="r2" onClose={() => undefined} />);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-action="save"]')!.click();
    });
    await flush();
    expect(fsWrite).toHaveBeenCalledWith(PATH_A, 'v1', ROOT);

    // 滞后旧读盘返回 'v0'：被 readGenRef 丢弃，绝不把编辑器静默回退到 'v0'
    staleReloadDef.resolve({ path: PATH_A, text: 'v0', truncated: false, ext: 'ts' });
    await flush();
    expect(useChatStore.getState().filePreviewViews[SID_A]?.[PATH_A]).toEqual({ mode: 'edit' });

    // 2. 磁盘暂时变成二进制后恢复文本：reloadFromDisk 允许二次探测自愈解除二进制锁定
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="r3" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).toContain('二进制文件');

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="r4" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).not.toContain('二进制文件');
  });

  it('Round-4 P1-1：组件在 reloadFromDisk / confirmGone 在途期间卸载，绝不触发二次探测、误调 onClose 或复活已清理记忆', async () => {
    const reloadDef = deferred<{ path: string; text: string; truncated: boolean; ext: string }>();
    let readCall = 0;
    const fsRead = vi.fn().mockImplementation(() => {
      readCall += 1;
      if (readCall === 1) return Promise.resolve({ path: PATH_A, text: 'v0', truncated: false, ext: 'ts' });
      return reloadDef.promise;
    });
    const fsExists = vi.fn().mockResolvedValue(false);
    const onClose = vi.fn();
    stubCyberslots({ fsRead, fsExists });

    const c1 = document.createElement('div');
    document.body.appendChild(c1);
    const r1 = createRoot(c1);
    roots.push(r1);

    await act(async () => {
      r1.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="u1" onClose={onClose} />);
    });
    await flush();

    // 1. reloadFromDisk 挂起期间卸载组件并清理 FilePreviewMemory → 滞后回包绝不能复活记忆
    await act(async () => {
      r1.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="u2" onClose={onClose} />);
    });
    await act(async () => {
      r1.unmount();
    });
    disposeRightPanelSession(SID_A, { tombstone: false });
    markSessionMemoryLive(SID_A);

    reloadDef.resolve({ path: PATH_A, text: 'late-disk', truncated: false, ext: 'ts' });
    await flush();
    expect(peekFilePreviewMemory(SID_A, PATH_A, { root: ROOT, sessionId: SID_A })).toBeNull();

    // 2. reloadFromDisk 失败进入 confirmGone 150ms 窗口期间卸载组件 → 不得做第二次探测或误调 onClose
    let readCall2 = 0;
    const fsRead2 = vi.fn().mockImplementation(() => {
      readCall2 += 1;
      if (readCall2 === 1) return Promise.resolve({ path: PATH_B, text: 'v0', truncated: false, ext: 'ts' });
      return Promise.reject(new Error('ENOENT'));
    });
    const fsExists2 = vi.fn().mockResolvedValue(false);
    const onClose2 = vi.fn();
    stubCyberslots({ fsRead: fsRead2, fsExists: fsExists2 });

    const c2 = document.createElement('div');
    document.body.appendChild(c2);
    const r2 = createRoot(c2);
    roots.push(r2);

    await act(async () => {
      r2.render(<FilePreview path={PATH_B} root={ROOT} sessionId={SID_B} reloadKey="d1" onClose={onClose2} />);
    });
    await flush();

    await act(async () => {
      r2.render(<FilePreview path={PATH_B} root={ROOT} sessionId={SID_B} reloadKey="d2" onClose={onClose2} />);
    });
    await flush();
    expect(fsExists2).toHaveBeenCalledTimes(1);

    await act(async () => {
      r2.unmount();
    });
    await new Promise((r) => setTimeout(r, 200));
    await flush();

    expect(fsExists2).toHaveBeenCalledTimes(1);
    expect(onClose2).not.toHaveBeenCalled();
  });

  it('Round-4 P2-1：冲突退回已确认版本或恢复基线时自动清除失效冲突横幅', async () => {
    let diskText = 'v0';
    const fsRead = vi.fn().mockImplementation(() =>
      Promise.resolve({ path: PATH_A, text: diskText, truncated: false, ext: 'ts' }),
    );
    stubCyberslots({ fsRead });

    useChatStore.getState().setFilePreviewView(SID_A, PATH_A, {
      mode: 'edit',
      draft: 'u1',
      baseline: 'v0',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="c1" onClose={() => undefined} />);
    });
    await flush();

    // 1. 磁盘变为 ai-1 → 弹冲突条 → 用户点「保留我的」记录三签名确认
    diskText = 'ai-1';
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="c2" onClose={() => undefined} />);
    });
    await flush();
    const keepBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('保留我的'))!;
    expect(keepBtn).toBeTruthy();
    await act(async () => keepBtn.click());
    await flush();
    expect(container.textContent).not.toContain('加载 AI 版本');

    // 2. 磁盘再变为 ai-2 → 弹新冲突条
    diskText = 'ai-2';
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="c3" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).toContain('加载 AI 版本');

    // 3. 磁盘撤销回已确认的 ai-1 → 失效的 ai-2 冲突条必须自动清除
    diskText = 'ai-1';
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="c4" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).not.toContain('加载 AI 版本');

    // 4. 磁盘再变为 ai-3 后撤销回基线 v0（dirty-same）→ 冲突条自动清除
    diskText = 'ai-3';
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="c5" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).toContain('加载 AI 版本');

    diskText = 'v0';
    await act(async () => {
      root.render(<FilePreview path={PATH_A} root={ROOT} sessionId={SID_A} reloadKey="c6" onClose={() => undefined} />);
    });
    await flush();
    expect(container.textContent).not.toContain('加载 AI 版本');
  });
});
