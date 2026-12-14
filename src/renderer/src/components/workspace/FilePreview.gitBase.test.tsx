// @vitest-environment jsdom
/**
 * FilePreview —— 「外部改盘后 git gutter / 状态徽标实时刷新」契约。
 *
 * 事故背景（用户复现）：预览着某个文件时，后台引擎/终端把盘上的文件改了，
 * 预览的 git 行级标记（gutter 色条）与文件级状态徽标**不跟着变**，必须关掉
 * 文件再重新打开才是新的。
 *
 * 根因：git 基准（`gitBaseContent` → HEAD 内容 + 状态码）只在 `[root, path]`
 * 变化时取一次，而这两者都只在「切文件」时变 —— 外部改盘不触发任何重取。
 * 对齐 VS Code：quick diff 在「工作树变化」事件上重算（`quickDiffModel.ts` 的
 * `provider.onDidChangeResources → triggerDiff`），而不是只算一次。
 *
 * 本文件钉死的判定边界：
 *  - 外部改盘推送 → **重取 git 基准**（这条直接对应用户报的 bug）；
 *  - 外部改盘推送 → 同时重读正文（gutter 与正文同拍，不错位）；
 *  - 推送**别的**路径 → 不重取（不能一有风吹草动就重跑 git）；
 *  - 换文件时仍照常清零重取（原有语义不能被本次改动破坏）；
 *  - 脏编辑（未保存草稿）时外部改盘 → 不覆盖草稿，转冲突提示（VS Code
 *    `never reload dirty models` 同款数据保护）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../../store/chatStore';
import FilePreview from './FilePreview';

const SID = 's-git';
const PATH = '/w/a.ts';
const OTHER = '/w/b.ts';
const ROOT = '/w';

const roots: Root[] = [];
/** 当前挂载实例收到的 fs:file-changed 监听器（卸载时由组件自行摘除）。 */
let changeListeners: Array<(paths: string[]) => void> = [];

function stubCyberslots(over: Record<string, unknown> = {}): void {
  Object.assign(window, {
    cyberslots: {
      fsRead: vi.fn().mockResolvedValue({ path: PATH, text: 'disk content', truncated: false, ext: 'ts' }),
      fsWrite: vi.fn().mockResolvedValue(undefined),
      gitBaseContent: vi.fn().mockResolvedValue({ base: 'head content', status: 'M' }),
      attachmentDataUrl: vi.fn().mockResolvedValue(null),
      fsExists: vi.fn().mockResolvedValue(true),
      fsWatch: vi.fn().mockResolvedValue(undefined),
      onFsFileChanged: vi.fn().mockImplementation((listener: (paths: string[]) => void) => {
        changeListeners.push(listener);
        return () => {
          changeListeners = changeListeners.filter((l) => l !== listener);
        };
      }),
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

/** 让挂载期的异步链（读盘 + git 基准）跑完。 */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** 模拟主进程推送一次「这些文件被外部改盘了」。 */
async function pushChange(paths: string[]): Promise<void> {
  await act(async () => {
    for (const l of [...changeListeners]) l(paths);
  });
  await settle();
}

beforeEach(() => {
  changeListeners = [];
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
});

describe('FilePreview —— 外部改盘后的 git 基准刷新', () => {
  it('挂载时取一次 git 基准（既有语义的基线）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(1);
    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledWith(ROOT, PATH);
  });

  it('本文件被外部改盘 → 重取 git 基准（用户报的 bug：gutter 不再陈旧）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();
    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(1);

    await pushChange([PATH]);

    // 关键断言：外部改盘必须触发基准重取，否则状态徽标/gutter 永远停在打开那一刻。
    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(2);
  });

  it('外部改盘同时重读正文（gutter 与正文同拍，不错位）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();
    expect(window.cyberslots.fsRead).toHaveBeenCalledTimes(1);

    await pushChange([PATH]);

    expect(window.cyberslots.fsRead).toHaveBeenCalledTimes(2);
  });

  it('推送别的路径 → 不重取、不重读（不为一处改动重跑 git）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    await pushChange([OTHER]);

    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(1);
    expect(window.cyberslots.fsRead).toHaveBeenCalledTimes(1);
  });

  it('批量推送里含本文件 → 命中（不要求路径单独成批）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    await pushChange([OTHER, PATH, '/w/c.ts']);

    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(2);
  });

  it('路径大小写/分隔符不一致也算命中（Windows 盘符与反斜杠混用）', async () => {
    await mount(<FilePreview path="C:\\w\\a.ts" root="C:\\w" sessionId={SID} onClose={vi.fn()} />);
    await settle();

    await pushChange(['c:/w/A.TS']);

    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(2);
  });

  it('POSIX 路径大小写严格隔离（/w/A.TS 不误命中 /w/a.ts）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    await pushChange(['/w/A.TS']);

    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(1);
  });

  it('挂载即向主进程声明监视本文件（订阅不是单向的）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    // 归并推送是 setTimeout(0) 一拍，等它落地。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(window.cyberslots.fsWatch).toHaveBeenCalled();
    const declared = (window.cyberslots.fsWatch as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as string[];
    expect(declared).toContain(PATH);
  });

  it('卸载后摘除订阅并停掉推送响应（不留幽灵监听）', async () => {
    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    const root = roots.pop();
    await act(async () => {
      root?.unmount();
    });
    const before = (window.cyberslots.gitBaseContent as ReturnType<typeof vi.fn>).mock.calls.length;

    // 组件已卸载：即使还有监听器残留，也不该再触发任何重取。
    await pushChange([PATH]);

    expect((window.cyberslots.gitBaseContent as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before);
    expect(changeListeners).toHaveLength(0);
  });
});

describe('FilePreview —— 换文件仍照常刷新（本次改动不破坏既有语义）', () => {
  it('切到另一个文件 → 重新取该文件的 git 基准', async () => {
    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();
    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(1);

    await act(async () => {
      roots[roots.length - 1]!.render(<FilePreview path={OTHER} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    });
    await settle();

    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(2);
    expect(window.cyberslots.gitBaseContent).toHaveBeenLastCalledWith(ROOT, OTHER);
    expect(container).toBeTruthy();
  });
});

describe('FilePreview —— 脏编辑下外部改盘的数据保护', () => {
  it('有未保存草稿时外部改盘 → 草稿不被覆盖，转冲突提示', async () => {
    // 脏快照：挂载期经 restoreDirty 恢复为编辑态草稿。
    useChatStore.getState().setFilePreviewView(SID, PATH, {
      mode: 'edit',
      draft: 'my unsaved edit',
      baseline: 'disk content',
    });
    // 外部把盘上的内容改了。
    const fsRead = vi
      .fn()
      .mockResolvedValueOnce({ path: PATH, text: 'disk content', truncated: false, ext: 'ts' })
      .mockResolvedValue({ path: PATH, text: 'changed on disk', truncated: false, ext: 'ts' });

    stubCyberslots({ fsRead });
    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    await pushChange([PATH]);

    // 用户的草稿必须原样保留（VS Code 同款：never reload dirty models）。
    expect(useChatStore.getState().filePreviewViews[SID]?.[PATH]?.draft).toBe('my unsaved edit');
    // 磁盘内容与本地不同 → 走冲突提示，而不是静默替换。
    expect(container.textContent).toContain('冲突');
  });

  it('脏编辑下外部改盘仍重取 git 基准（gutter 反映「我的草稿 vs HEAD」）', async () => {
    useChatStore.getState().setFilePreviewView(SID, PATH, {
      mode: 'edit',
      draft: 'my unsaved edit',
      baseline: 'disk content',
    });

    await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();
    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(1);

    await pushChange([PATH]);

    // 脏编辑不覆盖草稿，但基准该刷新还是要刷新（HEAD 可能被 commit 移走了）。
    expect(window.cyberslots.gitBaseContent).toHaveBeenCalledTimes(2);
  });
});
