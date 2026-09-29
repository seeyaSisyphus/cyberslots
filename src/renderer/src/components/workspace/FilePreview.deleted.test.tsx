// @vitest-environment jsdom
/**
 * 「已打开文件在磁盘上被删除」时 FilePreview 的失效契约（对齐 VS Code orphan 语义）。
 *
 * 事故背景（用户复现）：删除正在预览的文件后，预览仍长期显示已消失文件的内容 ——
 *  ① FileTree 删除不通知视图层；② 即便触发重读，失败也被 `.catch(() => undefined)`
 *  静默吞掉（旧注释「文件可能被回退删除：保留现有内容」）。
 *
 * 本文件钉死的判定边界：
 *  - **只认「确定不存在」**：探针报存在/报错（权限、网络盘瞬断一律 reject）时绝不
 *    关预览 —— 否则一次网络抖动就会把用户正在看的文件从界面上抹掉；
 *  - **脏编辑绝不自动关闭**：内容保留 + 横幅（VS Code closeOnFileDelete 默认
 *    false，且显式排除 dirty）；
 *  - **干净预览直接关闭**并清快照（不留幽灵，也不留脏键）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../../store/chatStore';
import FilePreview from './FilePreview';

const SID = 's-del';
const PATH = '/w/gone.ts';
const ROOT = '/w';

const roots: Root[] = [];

/** 探针默认实现：只对目标文件回 false；其余（含 root）回 true。 */
function stubCyberslots(over: Record<string, unknown> = {}): void {
  Object.assign(window, {
    cyberslots: {
      fsRead: vi.fn().mockRejectedValue(new Error("ENOENT: no such file or directory")),
      fsWrite: vi.fn().mockResolvedValue(undefined),
      gitBaseContent: vi.fn().mockResolvedValue({ base: null, status: '' }),
      attachmentDataUrl: vi.fn().mockResolvedValue(null),
      fsExists: vi.fn().mockImplementation((p: string) => Promise.resolve(p !== PATH)),
      openIn: vi.fn(),
      openersDetect: vi.fn().mockResolvedValue({}),
      ...over,
    },
  });
}

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container };
}

/** 让挂载期的异步链（fsRead reject → 探针 → 定态）跑完。 */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  // confirmGone 内含 150ms 二次确认延时。
  await act(async () => {
    await new Promise((r) => setTimeout(r, 200));
    await Promise.resolve();
  });
}

beforeEach(() => {
  useChatStore.setState({ filePreviewViews: {}, fsEvents: {}, workspaceViews: {} });
  stubCyberslots();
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
  vi.useRealTimers();
});

describe('FilePreview —— 文件被删除后的失效', () => {
  it('干净预览 + 确认已删除 → 关闭预览并清掉快照（不留幽灵，也不留脏键）', async () => {
    const onClose = vi.fn();
    useChatStore.getState().setFilePreviewView(SID, PATH, { mode: 'source' });

    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={onClose} />);
    await settle();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH]).toBeUndefined();
  });

  it('有未保存改动 + 确认已删除 → 不关闭、内容保留、出现删除横幅', async () => {
    const onClose = vi.fn();
    // 脏快照：draft ≠ baseline（挂载期经 restoreDirty 恢复为编辑态草稿）。
    useChatStore.getState().setFilePreviewView(SID, PATH, {
      mode: 'edit',
      draft: 'my unsaved edit',
      baseline: 'disk content',
    });

    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={onClose} />);
    await settle();

    // 脏编辑器永不自动关闭（VS Code 同款数据保护）。
    expect(onClose).not.toHaveBeenCalled();
    // 内容仍在（草稿没被清）。
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH]?.draft).toBe('my unsaved edit');
    // 删除横幅出现。
    expect(container.textContent).toContain('此文件已从磁盘删除');
  });

  it('探针首次 false 但复探为 true（原子保存/网络抖动）→ 不关闭也不报横幅', async () => {
    const onClose = vi.fn();
    let calls = 0;
    stubCyberslots({
      fsExists: vi.fn().mockImplementation((p: string) => {
        if (p !== PATH) return Promise.resolve(true);
        calls += 1;
        return Promise.resolve(calls > 1); // 第一次「不存在」，复探「又在了」
      }),
    });

    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={onClose} />);
    await settle();

    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('此文件已从磁盘删除');
  });

  it('探针 reject（权限/网络盘读不到）→ 视为「无法确认」，不关闭、不判死', async () => {
    const onClose = vi.fn();
    stubCyberslots({
      fsExists: vi.fn().mockRejectedValue(new Error('EPERM: operation not permitted')),
    });

    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={onClose} />);
    await settle();

    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('此文件已从磁盘删除');
  });

  it('文件与所属 root 同时消失（网络盘掉线）→ 保守不动：不关闭也不清快照', async () => {
    const onClose = vi.fn();
    stubCyberslots({ fsExists: vi.fn().mockResolvedValue(false) }); // 连 root 都 false
    // 先放一份干净快照：若判据写错（误当「已删除」）会被清掉，这条断言才有判别力。
    useChatStore.getState().setFilePreviewView(SID, PATH, { mode: 'source' });

    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={onClose} />);
    await settle();

    expect(onClose).not.toHaveBeenCalled();
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH]).toEqual({ mode: 'source' });
  });

  it('文件仍存在（读盘失败是别的原因）→ 维持原错误条，不判死', async () => {
    const onClose = vi.fn();
    stubCyberslots({ fsExists: vi.fn().mockResolvedValue(true) });

    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={onClose} />);
    await settle();

    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('此文件已从磁盘删除');
  });
});

/**
 * orphan 期间文件被外部重建时的**草稿保护**。
 *
 * 这是本功能最隐蔽的数据丢失面：orphan 态下用户仍在编辑（草稿只在内存里），
 * 此刻文件被外部重新创建 → 若直接把磁盘内容写进草稿，用户的编辑被静默抹掉。
 * 正确语义与 reload 通道一致：有未保存改动时只做冲突检测，交给用户二选一。
 */
describe('FilePreview —— orphan 期间文件重建', () => {
  it('重建且本地有未保存草稿 → 草稿不被覆盖，转为冲突提示', async () => {
    const onClose = vi.fn();
    let existsCalls = 0;
    stubCyberslots({
      // 挂载判定：已删除；回前台复探：文件又回来了。
      fsExists: vi.fn().mockImplementation((p: string) => {
        if (p !== PATH) return Promise.resolve(true);
        existsCalls += 1;
        return Promise.resolve(existsCalls > 2); // confirmGone 两探之后才「回来」
      }),
      // 重建后的磁盘内容与本地草稿不同。
      fsRead: vi.fn().mockImplementation(() => {
        const call = (window.cyberslots.fsRead as ReturnType<typeof vi.fn>).mock.calls.length;
        if (call === 1) return Promise.reject(new Error('ENOENT: no such file or directory'));
        return Promise.resolve({ path: PATH, text: 'recreated on disk', truncated: false, ext: 'ts' });
      }),
    });
    useChatStore.getState().setFilePreviewView(SID, PATH, {
      mode: 'edit',
      draft: 'my precious unsaved edit',
      baseline: 'old disk content',
    });

    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={onClose} />);
    await settle();

    // 先进入 orphan（脏 → 不关、保留内容）。
    expect(onClose).not.toHaveBeenCalled();

    // 回前台触发复探：文件已重建。
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
      await Promise.resolve();
    });

    // 用户的草稿必须原样保留（绝不能被重建后的磁盘内容顶掉）。
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH]?.draft).toBe('my precious unsaved edit');
    // 磁盘内容与本地不同 → 走冲突提示，而不是静默替换。
    expect(container.textContent).toContain('冲突');
  });
});
