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

    const wrapBtn = container.querySelector('svg.lucide-wrap-text')?.closest('button') as HTMLButtonElement | null;
    const saveBtn = wrapBtn?.nextElementSibling as HTMLButtonElement | null;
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
    const returnedWrapBtn = container.querySelector('svg.lucide-wrap-text')?.closest('button') as HTMLButtonElement | null;
    const returnedSaveBtn = returnedWrapBtn?.nextElementSibling as HTMLButtonElement | null;
    expect(container.querySelector('svg.lucide-eye')).toBeTruthy();
    expect(returnedSaveBtn?.disabled).toBe(false);

    // 旧实例 A 的 fsWrite 终于 resolve：不得把当前新实例 A 踢回 preview 态
    writeDef.resolve(undefined);
    await flush();
    expect(container.querySelector('svg.lucide-eye')).toBeTruthy();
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
});
